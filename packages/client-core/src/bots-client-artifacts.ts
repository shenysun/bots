import {
  ARTIFACT_MAX_REVISIONS,
  type ArtifactDetailDto,
  type ArtifactShareDto,
  type ArtifactStateDto,
  type ArtifactSummaryDto,
  type ArtifactsUpdatedPayload,
  type JsonObject,
} from '@bots/protocol';
import type { ClientState } from './bots-client-state.js';
import type { WsClient } from './ws-client.js';

export interface BotsClientArtifactContext {
  readonly ws: WsClient;
  readonly getState: () => ClientState;
  readonly updateState: (patch: Partial<ClientState>) => void;
}

export function artifactRevisionCacheKey(
  artifactId: string,
  version: number,
): string {
  return `${artifactId}:${version}`;
}

export function computeRetainedArtifactVersions(
  currentVersion: number,
): number[] {
  const start = Math.max(1, currentVersion - ARTIFACT_MAX_REVISIONS + 1);
  const versions: number[] = [];
  for (let v = start; v <= currentVersion; v += 1) {
    versions.push(v);
  }
  return versions;
}

function sortArtifactsDesc(
  artifacts: readonly ArtifactSummaryDto[],
): ArtifactSummaryDto[] {
  return [...artifacts].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function upsertArtifactSummary(
  artifacts: readonly ArtifactSummaryDto[],
  incoming: ArtifactSummaryDto,
): ArtifactSummaryDto[] {
  const exists = artifacts.some((a) => a.id === incoming.id);
  const next = exists
    ? artifacts.map((a) => (a.id === incoming.id ? incoming : a))
    : [incoming, ...artifacts];
  return sortArtifactsDesc(next);
}

export function reduceArtifactsList(
  artifacts: readonly ArtifactSummaryDto[],
): Partial<ClientState> {
  return {
    artifacts: sortArtifactsDesc(artifacts),
  };
}

export function reduceArtifactUpdated(
  state: ClientState,
  payload: ArtifactsUpdatedPayload,
): Partial<ClientState> {
  const { artifact } = payload;
  const nextArtifacts = upsertArtifactSummary(state.artifacts, artifact);
  const availableVersions = computeRetainedArtifactVersions(
    artifact.currentVersion,
  );
  const minRetainedVersion = availableVersions[0] ?? 1;
  const prefix = `${artifact.id}:`;

  let cacheChanged = false;
  const nextCache: Record<string, ArtifactDetailDto> = {};
  for (const [key, entry] of Object.entries(state.artifactRevisionsByKey)) {
    if (key.startsWith(prefix)) {
      cacheChanged = true;
      if (entry.revision.version < minRetainedVersion) {
        continue;
      }
      nextCache[key] = { ...entry, artifact, availableVersions };
    } else {
      nextCache[key] = entry;
    }
  }

  return {
    artifacts: nextArtifacts,
    ...(cacheChanged ? { artifactRevisionsByKey: nextCache } : {}),
    lastArtifactUpdatedEvent: payload,
  };
}

export function reduceArtifactDeleted(
  state: ClientState,
  artifactId: string,
): Partial<ClientState> {
  const nextArtifacts = state.artifacts.filter((a) => a.id !== artifactId);
  const prefix = `${artifactId}:`;
  const nextCache: Record<string, ArtifactDetailDto> = {};
  for (const [key, entry] of Object.entries(state.artifactRevisionsByKey)) {
    if (!key.startsWith(prefix)) {
      nextCache[key] = entry;
    }
  }
  const clearLastEvent =
    state.lastArtifactUpdatedEvent?.artifact.id === artifactId;
  const nextStates: Record<string, ArtifactStateDto> = {};
  for (const [id, entry] of Object.entries(state.artifactStatesById)) {
    if (id !== artifactId) {
      nextStates[id] = entry;
    }
  }
  return {
    artifacts: nextArtifacts,
    artifactRevisionsByKey: nextCache,
    artifactStatesById: nextStates,
    ...(clearLastEvent ? { lastArtifactUpdatedEvent: null } : {}),
  };
}

/**
 * Monotonic version deduplication: ignores stale snapshots whose `version` is
 * strictly lower than the version already held for that artifact.
 */
export function reduceArtifactStateUpdated(
  state: ClientState,
  snapshot: ArtifactStateDto,
): Partial<ClientState> {
  const existing = state.artifactStatesById[snapshot.artifactId];
  if (existing && snapshot.version < existing.version) {
    return {};
  }
  return {
    artifactStatesById: {
      ...state.artifactStatesById,
      [snapshot.artifactId]: snapshot,
    },
  };
}

export function reduceArtifactDetailCached(
  state: ClientState,
  detail: ArtifactDetailDto,
): Partial<ClientState> {
  const key = artifactRevisionCacheKey(
    detail.artifact.id,
    detail.revision.version,
  );
  return {
    artifacts: upsertArtifactSummary(state.artifacts, detail.artifact),
    artifactRevisionsByKey: {
      ...state.artifactRevisionsByKey,
      [key]: detail,
    },
  };
}

export async function listArtifactsInClient(
  ctx: BotsClientArtifactContext,
  params?: { pinnedOnly?: boolean },
): Promise<ArtifactSummaryDto[]> {
  const { artifacts } = await ctx.ws.call('artifacts.list', params ?? {});
  if (!params?.pinnedOnly) {
    ctx.updateState(reduceArtifactsList(artifacts));
  }
  return artifacts;
}

export async function getArtifactInClient(
  ctx: BotsClientArtifactContext,
  artifactId: string,
  version?: number,
): Promise<ArtifactDetailDto> {
  const state = ctx.getState();
  const targetVersion =
    version ??
    state.artifacts.find((a) => a.id === artifactId)?.currentVersion;
  if (targetVersion !== undefined) {
    const cached =
      state.artifactRevisionsByKey[
        artifactRevisionCacheKey(artifactId, targetVersion)
      ];
    if (cached) {
      return cached;
    }
  }

  const detail = await ctx.ws.call(
    'artifacts.get',
    version !== undefined ? { artifactId, version } : { artifactId },
  );
  ctx.updateState(reduceArtifactDetailCached(ctx.getState(), detail));
  return detail;
}

export async function pinArtifactInClient(
  ctx: BotsClientArtifactContext,
  artifactId: string,
  pinned: boolean,
): Promise<ArtifactSummaryDto> {
  const { artifact } = await ctx.ws.call('artifacts.pin', {
    artifactId,
    pinned,
  });
  ctx.updateState(reduceArtifactUpdated(ctx.getState(), { artifact }));
  return artifact;
}

export async function deleteArtifactInClient(
  ctx: BotsClientArtifactContext,
  artifactId: string,
): Promise<void> {
  await ctx.ws.call('artifacts.delete', { artifactId });
  ctx.updateState(reduceArtifactDeleted(ctx.getState(), artifactId));
}

export async function getArtifactStateInClient(
  ctx: BotsClientArtifactContext,
  artifactId: string,
): Promise<ArtifactStateDto> {
  const { state } = await ctx.ws.call('artifacts.state.get', { artifactId });
  const patch = reduceArtifactStateUpdated(ctx.getState(), state);
  if (Object.keys(patch).length > 0) {
    ctx.updateState(patch);
  }
  return ctx.getState().artifactStatesById[artifactId] ?? state;
}

export async function patchArtifactStateInClient(
  ctx: BotsClientArtifactContext,
  input: {
    artifactId: string;
    patch: JsonObject;
    expectedVersion?: number;
  },
): Promise<ArtifactStateDto> {
  const { state } = await ctx.ws.call('artifacts.state.patch', input);
  const patch = reduceArtifactStateUpdated(ctx.getState(), state);
  if (Object.keys(patch).length > 0) {
    ctx.updateState(patch);
  }
  return ctx.getState().artifactStatesById[input.artifactId] ?? state;
}

export async function getArtifactShareInClient(
  ctx: BotsClientArtifactContext,
  artifactId: string,
): Promise<ArtifactShareDto | null> {
  const { share } = await ctx.ws.call('artifacts.share.get', { artifactId });
  return share;
}

export async function createArtifactShareInClient(
  ctx: BotsClientArtifactContext,
  artifactId: string,
): Promise<{ share: ArtifactShareDto; url: string }> {
  return ctx.ws.call('artifacts.share.create', { artifactId });
}

export async function revokeArtifactShareInClient(
  ctx: BotsClientArtifactContext,
  artifactId: string,
): Promise<{ revoked: true; artifactId: string }> {
  return ctx.ws.call('artifacts.share.revoke', { artifactId });
}
