import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, lte } from 'drizzle-orm';
import type { MySql2Database } from 'drizzle-orm/mysql2';
import {
  ARTIFACT_MAX_REVISIONS,
  applyJsonMergePatch,
  createEmptyArtifactState,
  isPlainJsonObject,
  validateArtifactStateObject,
  type ArtifactDetailDto,
  type ArtifactKind,
  type ArtifactRevisionDto,
  type ArtifactStateDto,
  type ArtifactSummaryDto,
  type JsonObject,
} from '@bots/protocol';
import {
  botsArtifactRevisions,
  botsArtifactShares,
  botsArtifactStates,
  botsArtifacts,
} from '../db/schema.js';
import {
  createOrReplaceMysqlArtifactShare,
  getMysqlArtifactShare,
  resolveMysqlArtifactShareByTokenHash,
  revokeMysqlArtifactShare,
} from './mysql-artifact-shares.js';
import {
  assertArtifactContentWithinLimit,
  type ArtifactStore,
  type CreateArtifactInput,
  type CreateOrReplaceShareInput,
  type CreateOrReplaceShareResult,
  type GetArtifactResult,
  type GetShareResult,
  type ListArtifactsOptions,
  type PatchArtifactStateInput,
  type PatchArtifactStateResult,
  type ResolvedArtifactShare,
  type RevokeShareResult,
  type UpdateArtifactInput,
} from './artifact-types.js';

function mapArtifactRow(
  row: typeof botsArtifacts.$inferSelect,
): ArtifactSummaryDto {
  return {
    id: row.id,
    title: row.title,
    kind: row.kind as ArtifactKind,
    currentVersion: row.currentVersion,
    pinned: row.pinned,
    summary: row.summary ?? null,
    sourceSessionId: row.sourceSessionId ?? null,
    creatorBotId: row.creatorBotId,
    lastAuthorBotId: row.lastAuthorBotId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapRevisionRow(
  row: typeof botsArtifactRevisions.$inferSelect,
): ArtifactRevisionDto {
  return {
    artifactId: row.artifactId,
    version: row.version,
    content: row.content,
    summary: row.summary ?? null,
    authorBotId: row.authorBotId,
    createdAt: row.createdAt.toISOString(),
  };
}

export class MysqlArtifactStore implements ArtifactStore {
  constructor(private readonly db: MySql2Database) {}

  async createArtifact(input: CreateArtifactInput): Promise<ArtifactDetailDto> {
    assertArtifactContentWithinLimit(input.content);

    const id = randomUUID();
    const revisionId = randomUUID();
    const now = new Date();
    const normalizedSummary = input.summary?.trim() || null;

    const artifactRow = {
      id,
      userId: input.userId,
      title: input.title.trim(),
      kind: input.kind,
      currentVersion: 1,
      pinned: input.pinned ?? false,
      summary: normalizedSummary,
      sourceSessionId: input.sourceSessionId ?? null,
      creatorBotId: input.authorBotId,
      lastAuthorBotId: input.authorBotId,
      createdAt: now,
      updatedAt: now,
    };

    const revisionRow = {
      id: revisionId,
      artifactId: id,
      version: 1,
      content: input.content,
      summary: normalizedSummary,
      authorBotId: input.authorBotId,
      createdAt: now,
    };

    await this.db.transaction(async (tx) => {
      await tx.insert(botsArtifacts).values(artifactRow);
      await tx.insert(botsArtifactRevisions).values(revisionRow);
    });

    return {
      artifact: mapArtifactRow(artifactRow),
      revision: mapRevisionRow(revisionRow),
      availableVersions: [1],
    };
  }

  async updateArtifact(
    input: UpdateArtifactInput,
  ): Promise<ArtifactDetailDto | null> {
    assertArtifactContentWithinLimit(input.content);

    return this.db.transaction(async (tx) => {
      const existingRows = await tx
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

      const existing = existingRows[0];
      if (!existing) {
        return null;
      }

      const now = new Date();
      const nextVersion = existing.currentVersion + 1;
      const nextTitle = input.title?.trim() || existing.title;
      const nextSummary =
        input.summary !== undefined
          ? input.summary?.trim() || null
          : existing.summary ?? null;

      const revisionRow = {
        id: randomUUID(),
        artifactId: existing.id,
        version: nextVersion,
        content: input.content,
        summary: input.summary?.trim() || null,
        authorBotId: input.authorBotId,
        createdAt: now,
      };

      await tx.insert(botsArtifactRevisions).values(revisionRow);
      await tx
        .update(botsArtifacts)
        .set({
          title: nextTitle,
          currentVersion: nextVersion,
          summary: nextSummary,
          lastAuthorBotId: input.authorBotId,
          updatedAt: now,
        })
        .where(eq(botsArtifacts.id, existing.id));

      const pruneCutoff = nextVersion - ARTIFACT_MAX_REVISIONS;
      if (pruneCutoff >= 1) {
        await tx
          .delete(botsArtifactRevisions)
          .where(
            and(
              eq(botsArtifactRevisions.artifactId, existing.id),
              lte(botsArtifactRevisions.version, pruneCutoff),
            ),
          );
      }

      const versionRows = await tx
        .select({ version: botsArtifactRevisions.version })
        .from(botsArtifactRevisions)
        .where(eq(botsArtifactRevisions.artifactId, existing.id))
        .orderBy(asc(botsArtifactRevisions.version));

      return {
        artifact: mapArtifactRow({
          ...existing,
          title: nextTitle,
          currentVersion: nextVersion,
          summary: nextSummary,
          lastAuthorBotId: input.authorBotId,
          updatedAt: now,
        }),
        revision: mapRevisionRow(revisionRow),
        availableVersions: versionRows.map((r) => r.version),
      };
    });
  }

  async listArtifactsByUserId(
    userId: string,
    options?: ListArtifactsOptions,
  ): Promise<ArtifactSummaryDto[]> {
    const whereClause = options?.pinnedOnly
      ? and(eq(botsArtifacts.userId, userId), eq(botsArtifacts.pinned, true))
      : eq(botsArtifacts.userId, userId);

    const query = this.db
      .select()
      .from(botsArtifacts)
      .where(whereClause)
      .orderBy(desc(botsArtifacts.updatedAt));

    const rows =
      options?.limit !== undefined && options.limit > 0
        ? await query.limit(options.limit)
        : await query;

    return rows.map(mapArtifactRow);
  }

  async getArtifactForUser(
    userId: string,
    artifactId: string,
    version?: number,
  ): Promise<GetArtifactResult> {
    const artifactRows = await this.db
      .select()
      .from(botsArtifacts)
      .where(
        and(
          eq(botsArtifacts.id, artifactId),
          eq(botsArtifacts.userId, userId),
        ),
      )
      .limit(1);

    const artifactRow = artifactRows[0];
    if (!artifactRow) {
      return { status: 'not_found' };
    }

    const versionRows = await this.db
      .select({ version: botsArtifactRevisions.version })
      .from(botsArtifactRevisions)
      .where(eq(botsArtifactRevisions.artifactId, artifactId))
      .orderBy(asc(botsArtifactRevisions.version));

    const availableVersions = versionRows.map((r) => r.version);
    const targetVersion = version ?? artifactRow.currentVersion;

    const revisionRows = await this.db
      .select()
      .from(botsArtifactRevisions)
      .where(
        and(
          eq(botsArtifactRevisions.artifactId, artifactId),
          eq(botsArtifactRevisions.version, targetVersion),
        ),
      )
      .limit(1);

    const artifact = mapArtifactRow(artifactRow);
    const revisionRow = revisionRows[0];
    if (!revisionRow) {
      return { status: 'version_not_found', artifact, availableVersions };
    }

    return {
      status: 'ok',
      detail: {
        artifact,
        revision: mapRevisionRow(revisionRow),
        availableVersions,
      },
    };
  }

  async setArtifactPinned(
    userId: string,
    artifactId: string,
    pinned: boolean,
  ): Promise<ArtifactSummaryDto | null> {
    const existingRows = await this.db
      .select()
      .from(botsArtifacts)
      .where(
        and(
          eq(botsArtifacts.id, artifactId),
          eq(botsArtifacts.userId, userId),
        ),
      )
      .limit(1);
    const existing = existingRows[0];
    if (!existing) {
      return null;
    }
    const now = new Date();
    await this.db
      .update(botsArtifacts)
      .set({ pinned, updatedAt: now })
      .where(eq(botsArtifacts.id, artifactId));

    return mapArtifactRow({ ...existing, pinned, updatedAt: now });
  }

  async deleteArtifactForUser(
    userId: string,
    artifactId: string,
  ): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      // Lock parent row first to serialize against concurrent state.patch / share ops
      const existingRows = await tx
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
      if (!existingRows[0]) {
        return false;
      }
      await tx
        .delete(botsArtifactShares)
        .where(eq(botsArtifactShares.artifactId, artifactId));
      await tx
        .delete(botsArtifactStates)
        .where(eq(botsArtifactStates.artifactId, artifactId));
      await tx
        .delete(botsArtifactRevisions)
        .where(eq(botsArtifactRevisions.artifactId, artifactId));
      await tx
        .delete(botsArtifacts)
        .where(eq(botsArtifacts.id, artifactId));
      return true;
    });
  }

  async getArtifactState(
    userId: string,
    artifactId: string,
  ): Promise<ArtifactStateDto | null> {
    const artifactRows = await this.db
      .select({ id: botsArtifacts.id })
      .from(botsArtifacts)
      .where(
        and(
          eq(botsArtifacts.id, artifactId),
          eq(botsArtifacts.userId, userId),
        ),
      )
      .limit(1);
    if (!artifactRows[0]) {
      return null;
    }

    const stateRows = await this.db
      .select()
      .from(botsArtifactStates)
      .where(eq(botsArtifactStates.artifactId, artifactId))
      .limit(1);
    const row = stateRows[0];
    if (!row) {
      return createEmptyArtifactState(artifactId);
    }
    return mapStateRow(row);
  }

  async patchArtifactState(
    input: PatchArtifactStateInput,
  ): Promise<PatchArtifactStateResult> {
    if (!isPlainJsonObject(input.patch)) {
      return {
        status: 'invalid',
        message: 'Artifact state patch must be a plain JSON object',
      };
    }

    return this.db.transaction(async (tx) => {
      // Lock parent bots_artifacts row first inside the transaction
      const parentRows = await tx
        .select({ id: botsArtifacts.id })
        .from(botsArtifacts)
        .where(
          and(
            eq(botsArtifacts.id, input.artifactId),
            eq(botsArtifacts.userId, input.userId),
          ),
        )
        .for('update')
        .limit(1);
      if (!parentRows[0]) {
        return { status: 'not_found' };
      }

      const existingRows = await tx
        .select()
        .from(botsArtifactStates)
        .where(eq(botsArtifactStates.artifactId, input.artifactId))
        .for('update')
        .limit(1);
      const existingRow = existingRows[0];
      const current = existingRow
        ? mapStateRow(existingRow)
        : createEmptyArtifactState(input.artifactId);

      if (
        input.expectedVersion !== undefined &&
        input.expectedVersion !== current.version
      ) {
        return { status: 'conflict', current };
      }

      const merged = applyJsonMergePatch(current.state, input.patch);
      const validated = validateArtifactStateObject(merged);
      if (!validated.ok) {
        return validated.code === 'ARTIFACT_STATE_TOO_LARGE'
          ? { status: 'too_large', message: validated.message }
          : { status: 'invalid', message: validated.message };
      }

      const nextVersion = current.version + 1;
      const now = new Date();
      if (existingRow) {
        await tx
          .update(botsArtifactStates)
          .set({
            stateJson: validated.json,
            version: nextVersion,
            updatedBy: input.updatedBy,
            updatedAt: now,
          })
          .where(eq(botsArtifactStates.artifactId, input.artifactId));
      } else {
        await tx.insert(botsArtifactStates).values({
          artifactId: input.artifactId,
          userId: input.userId,
          stateJson: validated.json,
          version: nextVersion,
          updatedBy: input.updatedBy,
          updatedAt: now,
        });
      }

      return {
        status: 'ok',
        state: {
          artifactId: input.artifactId,
          version: nextVersion,
          state: validated.value,
          updatedBy: input.updatedBy,
          updatedAt: now.toISOString(),
        },
      };
    });
  }

  getShare(userId: string, artifactId: string): Promise<GetShareResult> {
    return getMysqlArtifactShare(this.db, userId, artifactId);
  }

  createOrReplaceShare(
    input: CreateOrReplaceShareInput,
  ): Promise<CreateOrReplaceShareResult> {
    return createOrReplaceMysqlArtifactShare(this.db, input);
  }

  revokeShare(userId: string, artifactId: string): Promise<RevokeShareResult> {
    return revokeMysqlArtifactShare(this.db, userId, artifactId);
  }

  resolveShareByTokenHash(
    tokenHash: string,
  ): Promise<ResolvedArtifactShare | null> {
    return resolveMysqlArtifactShareByTokenHash(this.db, tokenHash);
  }
}

function mapStateRow(
  row: typeof botsArtifactStates.$inferSelect,
): ArtifactStateDto {
  let parsed: JsonObject = {};
  try {
    const raw = JSON.parse(row.stateJson);
    if (isPlainJsonObject(raw)) {
      parsed = raw;
    }
  } catch {
    parsed = {};
  }
  return {
    artifactId: row.artifactId,
    version: row.version,
    state: parsed,
    updatedBy: row.updatedBy ?? null,
    updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null,
  };
}
