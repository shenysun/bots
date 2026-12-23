import { randomUUID } from 'node:crypto';
import {
  ARTIFACT_MAX_REVISIONS,
  applyJsonMergePatch,
  createEmptyArtifactState,
  isPlainJsonObject,
  validateArtifactStateObject,
  type ArtifactDetailDto,
  type ArtifactRevisionDto,
  type ArtifactStateDto,
  type ArtifactSummaryDto,
} from '@bots/protocol';
import {
  assertArtifactContentWithinLimit,
  type ArtifactStore,
  type CreateArtifactInput,
  type GetArtifactResult,
  type ListArtifactsOptions,
  type PatchArtifactStateInput,
  type PatchArtifactStateResult,
  type UpdateArtifactInput,
} from './artifact-types.js';

interface StoredArtifact {
  userId: string;
  summary: ArtifactSummaryDto;
  revisions: Map<number, ArtifactRevisionDto>;
}

function cloneSummary(s: ArtifactSummaryDto): ArtifactSummaryDto {
  return { ...s };
}

function cloneRevision(r: ArtifactRevisionDto): ArtifactRevisionDto {
  return { ...r };
}

function listSortedVersions(revisions: Map<number, ArtifactRevisionDto>): number[] {
  return [...revisions.keys()].sort((a, b) => a - b);
}

export class InMemoryArtifactStore implements ArtifactStore {
  private readonly artifactsById = new Map<string, StoredArtifact>();
  private readonly statesByArtifactId = new Map<string, ArtifactStateDto>();

  async createArtifact(input: CreateArtifactInput): Promise<ArtifactDetailDto> {
    assertArtifactContentWithinLimit(input.content);

    const id = randomUUID();
    const now = new Date().toISOString();
    const normalizedSummary = input.summary?.trim() || null;

    const summary: ArtifactSummaryDto = {
      id,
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

    const revision: ArtifactRevisionDto = {
      artifactId: id,
      version: 1,
      content: input.content,
      summary: normalizedSummary,
      authorBotId: input.authorBotId,
      createdAt: now,
    };

    const revisions = new Map<number, ArtifactRevisionDto>([[1, revision]]);
    this.artifactsById.set(id, { userId: input.userId, summary, revisions });

    return {
      artifact: cloneSummary(summary),
      revision: cloneRevision(revision),
      availableVersions: [1],
    };
  }

  async updateArtifact(
    input: UpdateArtifactInput,
  ): Promise<ArtifactDetailDto | null> {
    assertArtifactContentWithinLimit(input.content);

    const stored = this.artifactsById.get(input.artifactId);
    if (!stored || stored.userId !== input.userId) {
      return null;
    }

    const now = new Date().toISOString();
    const nextVersion = stored.summary.currentVersion + 1;
    const normalizedSummary =
      input.summary !== undefined
        ? input.summary?.trim() || null
        : stored.summary.summary;

    const nextSummary: ArtifactSummaryDto = {
      ...stored.summary,
      title: input.title?.trim() || stored.summary.title,
      currentVersion: nextVersion,
      summary: normalizedSummary,
      lastAuthorBotId: input.authorBotId,
      updatedAt: now,
    };

    const revision: ArtifactRevisionDto = {
      artifactId: stored.summary.id,
      version: nextVersion,
      content: input.content,
      summary: input.summary?.trim() || null,
      authorBotId: input.authorBotId,
      createdAt: now,
    };

    stored.summary = nextSummary;
    stored.revisions.set(nextVersion, revision);

    const minRetainedVersion = nextVersion - ARTIFACT_MAX_REVISIONS + 1;
    if (minRetainedVersion > 1) {
      for (const ver of stored.revisions.keys()) {
        if (ver < minRetainedVersion) {
          stored.revisions.delete(ver);
        }
      }
    }

    return {
      artifact: cloneSummary(nextSummary),
      revision: cloneRevision(revision),
      availableVersions: listSortedVersions(stored.revisions),
    };
  }

  async listArtifactsByUserId(
    userId: string,
    options?: ListArtifactsOptions,
  ): Promise<ArtifactSummaryDto[]> {
    const items: ArtifactSummaryDto[] = [];
    for (const stored of this.artifactsById.values()) {
      if (stored.userId !== userId) continue;
      if (options?.pinnedOnly && !stored.summary.pinned) continue;
      items.push(cloneSummary(stored.summary));
    }
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    if (options?.limit !== undefined && options.limit > 0) {
      return items.slice(0, options.limit);
    }
    return items;
  }

  async getArtifactForUser(
    userId: string,
    artifactId: string,
    version?: number,
  ): Promise<GetArtifactResult> {
    const stored = this.artifactsById.get(artifactId);
    if (!stored || stored.userId !== userId) {
      return { status: 'not_found' };
    }

    const availableVersions = listSortedVersions(stored.revisions);
    const targetVersion = version ?? stored.summary.currentVersion;
    const revision = stored.revisions.get(targetVersion);
    if (!revision) {
      return {
        status: 'version_not_found',
        artifact: cloneSummary(stored.summary),
        availableVersions,
      };
    }

    return {
      status: 'ok',
      detail: {
        artifact: cloneSummary(stored.summary),
        revision: cloneRevision(revision),
        availableVersions,
      },
    };
  }

  async setArtifactPinned(
    userId: string,
    artifactId: string,
    pinned: boolean,
  ): Promise<ArtifactSummaryDto | null> {
    const stored = this.artifactsById.get(artifactId);
    if (!stored || stored.userId !== userId) {
      return null;
    }

    const nextSummary: ArtifactSummaryDto = {
      ...stored.summary,
      pinned,
      updatedAt: new Date().toISOString(),
    };
    stored.summary = nextSummary;
    return cloneSummary(nextSummary);
  }

  async deleteArtifactForUser(
    userId: string,
    artifactId: string,
  ): Promise<boolean> {
    const stored = this.artifactsById.get(artifactId);
    if (!stored || stored.userId !== userId) {
      return false;
    }
    this.statesByArtifactId.delete(artifactId);
    return this.artifactsById.delete(artifactId);
  }

  async getArtifactState(
    userId: string,
    artifactId: string,
  ): Promise<ArtifactStateDto | null> {
    const stored = this.artifactsById.get(artifactId);
    if (!stored || stored.userId !== userId) {
      return null;
    }
    const existing = this.statesByArtifactId.get(artifactId);
    if (!existing) {
      return createEmptyArtifactState(artifactId);
    }
    return structuredClone(existing);
  }

  async patchArtifactState(
    input: PatchArtifactStateInput,
  ): Promise<PatchArtifactStateResult> {
    const stored = this.artifactsById.get(input.artifactId);
    if (!stored || stored.userId !== input.userId) {
      return { status: 'not_found' };
    }
    if (!isPlainJsonObject(input.patch)) {
      return {
        status: 'invalid',
        message: 'Artifact state patch must be a plain JSON object',
      };
    }

    const current =
      this.statesByArtifactId.get(input.artifactId) ??
      createEmptyArtifactState(input.artifactId);

    if (
      input.expectedVersion !== undefined &&
      input.expectedVersion !== current.version
    ) {
      return { status: 'conflict', current: structuredClone(current) };
    }

    const merged = applyJsonMergePatch(current.state, input.patch);
    const validated = validateArtifactStateObject(merged);
    if (!validated.ok) {
      return validated.code === 'ARTIFACT_STATE_TOO_LARGE'
        ? { status: 'too_large', message: validated.message }
        : { status: 'invalid', message: validated.message };
    }

    const next: ArtifactStateDto = {
      artifactId: input.artifactId,
      version: current.version + 1,
      state: validated.value,
      updatedBy: input.updatedBy,
      updatedAt: new Date().toISOString(),
    };
    this.statesByArtifactId.set(input.artifactId, next);
    return { status: 'ok', state: structuredClone(next) };
  }
}
