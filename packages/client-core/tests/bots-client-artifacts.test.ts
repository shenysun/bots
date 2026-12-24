import {
  ARTIFACT_MAX_REVISIONS,
  type ArtifactDetailDto,
  type ArtifactSummaryDto,
} from '@bots/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  artifactRevisionCacheKey,
  deleteArtifactInClient,
  getArtifactInClient,
  getArtifactShareInClient,
  getArtifactStateInClient,
  listArtifactsInClient,
  patchArtifactStateInClient,
  pinArtifactInClient,
  createArtifactShareInClient,
  revokeArtifactShareInClient,
  reduceArtifactDeleted,
  reduceArtifactStateUpdated,
  reduceArtifactUpdated,
} from '../src/bots-client-artifacts.js';
import {
  INITIAL_CLIENT_STATE,
  type ClientState,
} from '../src/bots-client-state.js';
import type { WsClient } from '../src/ws-client.js';

function makeSummary(
  overrides: Partial<ArtifactSummaryDto> = {},
): ArtifactSummaryDto {
  return {
    id: 'art-1',
    title: 'Sales Dashboard',
    kind: 'html',
    currentVersion: 1,
    pinned: false,
    summary: 'v1',
    sourceSessionId: 'bot-1',
    creatorBotId: 'bot-1',
    lastAuthorBotId: 'bot-1',
    createdAt: '2026-04-01T00:00:00.000Z',
    updatedAt: '2026-04-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeDetail(
  summary: ArtifactSummaryDto,
  content = '<h1>v1</h1>',
  availableVersions = [summary.currentVersion],
): ArtifactDetailDto {
  return {
    artifact: summary,
    revision: {
      artifactId: summary.id,
      version: summary.currentVersion,
      content,
      summary: summary.summary,
      authorBotId: summary.lastAuthorBotId,
      createdAt: summary.updatedAt,
    },
    availableVersions,
  };
}

function createStoreHarness(
  wsCallImpl: (method: string, params?: unknown) => Promise<unknown>,
) {
  let state: ClientState = { ...INITIAL_CLIENT_STATE };
  const call = vi.fn(wsCallImpl);
  const ws = { call } as unknown as WsClient;
  const ctx = {
    ws,
    getState: () => state,
    updateState: (patch: Partial<ClientState>) => {
      state = { ...state, ...patch };
    },
  };
  return {
    ctx,
    call,
    getState: () => state,
  };
}

describe('@bots/client-core artifacts store', () => {
  it('lists artifacts immutably and caches lazy getArtifact fetches by (artifactId, version)', async () => {
    const a1 = makeSummary({
      id: 'art-1',
      currentVersion: 2,
      updatedAt: '2026-04-02T00:00:00.000Z',
    });
    const detailV2 = makeDetail(a1, '<h1>v2</h1>', [1, 2]);
    const detailV1: ArtifactDetailDto = {
      artifact: a1,
      revision: {
        artifactId: 'art-1',
        version: 1,
        content: '<h1>v1</h1>',
        summary: 'v1',
        authorBotId: 'bot-1',
        createdAt: '2026-04-01T00:00:00.000Z',
      },
      availableVersions: [1, 2],
    };

    const harness = createStoreHarness(async (method, params) => {
      if (method === 'artifacts.list') {
        return { artifacts: [a1] };
      }
      if (method === 'artifacts.get') {
        const p = params as { artifactId: string; version?: number };
        return p.version === 1 ? detailV1 : detailV2;
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    const beforeArtifacts = harness.getState().artifacts;
    await listArtifactsInClient(harness.ctx);
    expect(harness.getState().artifacts).toEqual([a1]);
    expect(harness.getState().artifacts).not.toBe(beforeArtifacts);

    // First fetch for latest (v2) hits WS and caches under art-1:2
    const first = await getArtifactInClient(harness.ctx, 'art-1');
    expect(first.revision.content).toBe('<h1>v2</h1>');
    expect(
      harness.getState().artifactRevisionsByKey[
        artifactRevisionCacheKey('art-1', 2)
      ]?.revision.content,
    ).toBe('<h1>v2</h1>');

    // Second fetch for latest (v2) is served from cache (no extra WS call)
    const callsBefore = harness.call.mock.calls.length;
    const second = await getArtifactInClient(harness.ctx, 'art-1');
    expect(second.revision.content).toBe('<h1>v2</h1>');
    expect(harness.call.mock.calls.length).toBe(callsBefore);

    // Explicit fetch for v1 hits WS and caches under art-1:1
    const v1 = await getArtifactInClient(harness.ctx, 'art-1', 1);
    expect(v1.revision.content).toBe('<h1>v1</h1>');
    expect(harness.call.mock.calls.length).toBe(callsBefore + 1);
  });

  it('reconciles live artifacts.updated and artifacts.deleted events with cache eviction', () => {
    const v1 = makeSummary({ id: 'art-1', currentVersion: 1, pinned: false });
    const v2 = makeSummary({
      id: 'art-1',
      currentVersion: 2,
      pinned: true,
      updatedAt: '2026-04-03T00:00:00.000Z',
    });
    const other = makeSummary({
      id: 'art-2',
      title: 'Other',
      updatedAt: '2026-04-02T00:00:00.000Z',
    });

    const initial: ClientState = {
      ...INITIAL_CLIENT_STATE,
      artifacts: [other, v1],
      artifactRevisionsByKey: {
        'art-1:1': makeDetail(v1, '<h1>v1</h1>', [1]),
        'art-2:1': makeDetail(other, '<h1>other</h1>', [1]),
      },
    };

    const updatedPatch = reduceArtifactUpdated(initial, {
      artifact: v2,
      sourceSessionId: 'bot-1',
      runId: 'run-9',
    });
    const afterUpdate: ClientState = { ...initial, ...updatedPatch };
    expect(afterUpdate.artifacts.map((a) => a.id)).toEqual(['art-1', 'art-2']);
    expect(afterUpdate.artifacts[0]?.pinned).toBe(true);
    expect(afterUpdate.lastArtifactUpdatedEvent?.runId).toBe('run-9');
    // Cached revision metadata refreshed immutably
    expect(afterUpdate.artifactRevisionsByKey['art-1:1']?.artifact.pinned).toBe(
      true,
    );
    expect(initial.artifactRevisionsByKey['art-1:1']?.artifact.pinned).toBe(
      false,
    );

    const deletedPatch = reduceArtifactDeleted(afterUpdate, 'art-1');
    const afterDelete: ClientState = { ...afterUpdate, ...deletedPatch };
    expect(afterDelete.artifacts.map((a) => a.id)).toEqual(['art-2']);
    expect(afterDelete.artifactRevisionsByKey['art-1:1']).toBeUndefined();
    expect(afterDelete.artifactRevisionsByKey['art-2:1']).toBeDefined();
    expect(afterDelete.lastArtifactUpdatedEvent).toBeNull();
  });

  it('supports pinArtifact and deleteArtifact RPC methods', async () => {
    const a1 = makeSummary({ id: 'art-1', pinned: false });
    const a1Pinned = makeSummary({ id: 'art-1', pinned: true });

    const harness = createStoreHarness(async (method) => {
      if (method === 'artifacts.pin') {
        return { artifact: a1Pinned };
      }
      if (method === 'artifacts.delete') {
        return { deleted: true, artifactId: 'art-1' };
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    harness.ctx.updateState({
      artifacts: [a1],
      artifactRevisionsByKey: { 'art-1:1': makeDetail(a1) },
    });

    const pinned = await pinArtifactInClient(harness.ctx, 'art-1', true);
    expect(pinned.pinned).toBe(true);
    expect(harness.getState().artifacts[0]?.pinned).toBe(true);

    await deleteArtifactInClient(harness.ctx, 'art-1');
    expect(harness.getState().artifacts).toEqual([]);
    expect(harness.getState().artifactRevisionsByKey['art-1:1']).toBeUndefined();
  });

  it('keeps cached availableVersions aligned with retained revision window and evicts pruned revisions', () => {
    const v1 = makeSummary({ id: 'art-1', currentVersion: 1 });
    const v10 = makeSummary({ id: 'art-1', currentVersion: 10 });
    const initial: ClientState = {
      ...INITIAL_CLIENT_STATE,
      artifacts: [v1],
      artifactRevisionsByKey: {
        'art-1:1': makeDetail(v1, '<h1>v1</h1>', [1]),
        'art-1:10': makeDetail(v10, '<h1>v10</h1>', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
      },
    };

    // Jump from v1 -> v3 while v1 is cached: intermediate v2 MUST appear in availableVersions
    const v3 = makeSummary({
      id: 'art-1',
      currentVersion: 3,
      updatedAt: '2026-04-03T00:00:00.000Z',
    });
    const afterV3: ClientState = {
      ...initial,
      ...reduceArtifactUpdated(initial, { artifact: v3 }),
    };
    expect(afterV3.artifactRevisionsByKey['art-1:1']?.availableVersions).toEqual([
      1, 2, 3,
    ]);

    // Jump past retention cap (v55): pruned v1..v5 are dropped and cached v1 is evicted, while v10 stays updated
    const v55 = makeSummary({
      id: 'art-1',
      currentVersion: ARTIFACT_MAX_REVISIONS + 5,
      updatedAt: '2026-04-04T00:00:00.000Z',
    });
    const afterV55: ClientState = {
      ...afterV3,
      ...reduceArtifactUpdated(afterV3, { artifact: v55 }),
    };
    expect(afterV55.artifactRevisionsByKey['art-1:1']).toBeUndefined();
    const cachedV10 = afterV55.artifactRevisionsByKey['art-1:10'];
    expect(cachedV10).toBeDefined();
    expect(cachedV10?.availableVersions).toHaveLength(ARTIFACT_MAX_REVISIONS);
    expect(cachedV10?.availableVersions[0]).toBe(6);
    expect(cachedV10?.availableVersions.at(-1)).toBe(
      ARTIFACT_MAX_REVISIONS + 5,
    );
  });

  it('deduplicates artifact state updates monotonically (drops v1 arriving after v2) and cleans up on delete', async () => {
    const v1State = {
      artifactId: 'art-1',
      version: 1,
      state: { step: 1 },
      updatedBy: 'user-1',
      updatedAt: '2026-04-01T00:00:00.000Z',
    };
    const v2State = {
      artifactId: 'art-1',
      version: 2,
      state: { step: 2 },
      updatedBy: 'bot-1',
      updatedAt: '2026-04-01T00:01:00.000Z',
    };

    const s0: ClientState = { ...INITIAL_CLIENT_STATE };
    const s1: ClientState = { ...s0, ...reduceArtifactStateUpdated(s0, v2State) };
    expect(s1.artifactStatesById['art-1']?.version).toBe(2);
    expect(s0.artifactStatesById['art-1']).toBeUndefined();

    // Stale v1 arriving after v2 is ignored
    const stalePatch = reduceArtifactStateUpdated(s1, v1State);
    expect(stalePatch).toEqual({});
    expect(s1.artifactStatesById['art-1']?.version).toBe(2);

    // Delete evicts artifact state
    const afterDelete: ClientState = { ...s1, ...reduceArtifactDeleted(s1, 'art-1') };
    expect(afterDelete.artifactStatesById['art-1']).toBeUndefined();

    // RPC helpers update store
    const harness = createStoreHarness(async (method) => {
      if (method === 'artifacts.state.get') {
        return { state: v1State };
      }
      if (method === 'artifacts.state.patch') {
        return { state: v2State };
      }
      throw new Error(`Unexpected method: ${method}`);
    });
    const fetched = await getArtifactStateInClient(harness.ctx, 'art-1');
    expect(fetched.version).toBe(1);
    const patched = await patchArtifactStateInClient(harness.ctx, {
      artifactId: 'art-1',
      patch: { step: 2 },
      expectedVersion: 1,
    });
    expect(patched.version).toBe(2);
    expect(harness.getState().artifactStatesById['art-1']?.state).toEqual({ step: 2 });
  });

  it('supports getArtifactShare, createArtifactShare, and revokeArtifactShare RPC methods', async () => {
    const shareDto = {
      artifactId: 'art-1',
      tokenPrefix: 'shr_abc12345',
      snapshotVersion: 2,
      createdAt: '2026-04-02T00:00:00.000Z',
    };
    const shareUrl = 'http://127.0.0.1:8787/api/shared/artifacts/shr_abc12345_full';
    const harness = createStoreHarness(async (method, params) => {
      if (method === 'artifacts.share.get') {
        expect(params).toEqual({ artifactId: 'art-1' });
        return { share: shareDto };
      }
      if (method === 'artifacts.share.create') {
        expect(params).toEqual({ artifactId: 'art-1' });
        return { share: shareDto, url: shareUrl };
      }
      if (method === 'artifacts.share.revoke') {
        expect(params).toEqual({ artifactId: 'art-1' });
        return { revoked: true as const, artifactId: 'art-1' };
      }
      throw new Error(`Unexpected method: ${method}`);
    });

    const existing = await getArtifactShareInClient(harness.ctx, 'art-1');
    expect(existing).toEqual(shareDto);

    const created = await createArtifactShareInClient(harness.ctx, 'art-1');
    expect(created).toEqual({ share: shareDto, url: shareUrl });

    const revoked = await revokeArtifactShareInClient(harness.ctx, 'art-1');
    expect(revoked).toEqual({ revoked: true, artifactId: 'art-1' });
  });
});
