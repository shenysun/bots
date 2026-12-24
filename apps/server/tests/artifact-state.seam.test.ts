import { describe, expect, it, vi } from 'vitest';
import type { ErrorCode } from '@bots/protocol';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import {
  handleArtifactsStateGet,
  handleArtifactsStatePatch,
  type ArtifactHandlerContext,
} from '../src/ws/artifact-handlers.js';
import type { WsConnectionRegistry } from '../src/ws/connection.js';

function createHandlerHarness(params: unknown, userId: string, repo: InMemoryBotsRepository) {
  const ok = vi.fn();
  const error = vi.fn<(code: ErrorCode, message: string, details?: unknown) => void>();
  const broadcastToUser = vi.fn();
  const ctx: ArtifactHandlerContext = {
    conn: { userId },
    repository: repo,
    registry: { broadcastToUser } as unknown as WsConnectionRegistry,
    reply: {
      ok,
      error,
      params(schema, message) {
        const parsed = schema.safeParse(params ?? {});
        if (!parsed.success) {
          error('VALIDATION_ERROR', message);
          return null;
        }
        return parsed.data;
      },
    },
  };
  return { ctx, ok, error, broadcastToUser };
}

describe('artifacts.state WS handlers seam', () => {
  it('supports get, patch, OCC conflict, and broadcasts state.updated without sourceSessionId/runId', async () => {
    const repo = new InMemoryBotsRepository();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'state-ws@bots.local',
      passwordHash: 'hash',
      displayName: 'State WS',
    });

    const created = await repo.createArtifact({
      userId: user.id,
      title: 'Reading List',
      kind: 'html',
      content: '<h1>List</h1>',
      authorBotId: defaultBot.id,
    });

    const getH = createHandlerHarness(
      { artifactId: created.artifact.id },
      user.id,
      repo,
    );
    await handleArtifactsStateGet(getH.ctx);
    expect(getH.ok).toHaveBeenCalledWith({
      state: {
        artifactId: created.artifact.id,
        version: 0,
        state: {},
        updatedBy: null,
        updatedAt: null,
      },
    });

    const patchH = createHandlerHarness(
      {
        artifactId: created.artifact.id,
        patch: { items: ['Dune'] },
        expectedVersion: 0,
      },
      user.id,
      repo,
    );
    await handleArtifactsStatePatch(patchH.ctx);
    expect(patchH.ok).toHaveBeenCalledTimes(1);
    expect(patchH.broadcastToUser).toHaveBeenCalledTimes(1);
    const [targetUserId, eventName, payload] = patchH.broadcastToUser.mock.calls[0]!;
    expect(targetUserId).toBe(user.id);
    expect(eventName).toBe('artifacts.state.updated');
    expect('sourceSessionId' in payload).toBe(false);
    expect('runId' in payload).toBe(false);
    expect(payload.state.version).toBe(1);
    expect(payload.state.state).toEqual({ items: ['Dune'] });

    // Stale OCC returns ARTIFACT_STATE_CONFLICT with current version and state
    const conflictH = createHandlerHarness(
      {
        artifactId: created.artifact.id,
        patch: { items: ['Stale'] },
        expectedVersion: 0,
      },
      user.id,
      repo,
    );
    await handleArtifactsStatePatch(conflictH.ctx);
    expect(conflictH.ok).not.toHaveBeenCalled();
    expect(conflictH.broadcastToUser).not.toHaveBeenCalled();
    expect(conflictH.error).toHaveBeenCalledWith(
      'ARTIFACT_STATE_CONFLICT',
      expect.any(String),
      { version: 1, state: { items: ['Dune'] } },
    );

    await repo.close();
  });
});
