import {
  ARTIFACT_MAX_CONTENT_BYTES,
  ARTIFACT_MAX_REVISIONS,
  type ErrorCode,
} from '@bots/protocol';
import { describe, expect, it, vi } from 'vitest';
import {
  ARTIFACT_ALLOWED_MCP_TOOLS,
  ARTIFACT_TOOL_NAMES,
  createArtifactToolDispatcher,
} from '../src/mcp/artifact-mcp.js';
import { createSelfConfigToolDispatcher } from '../src/mcp/self-config-mcp.js';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import {
  handleArtifactsDelete,
  handleArtifactsGet,
  handleArtifactsList,
  handleArtifactsPin,
} from '../src/ws/artifact-handlers.js';
import { WsConnectionRegistry } from '../src/ws/connection.js';

function createWsReply(rawParams: unknown) {
  let okData: unknown;
  let errorResult: { code: ErrorCode; message: string; details?: unknown } | null =
    null;
  return {
    reply: {
      ok(data: unknown) {
        okData = data;
      },
      error(code: ErrorCode, message: string, details?: unknown) {
        errorResult = { code, message, details };
      },
      params<S extends { safeParse(v: unknown): { success: boolean; data?: unknown } }>(
        schema: S,
        message: string,
      ) {
        const parsed = schema.safeParse(rawParams ?? {});
        if (!parsed.success) {
          errorResult = { code: 'VALIDATION_ERROR', message };
          return null;
        }
        return parsed.data;
      },
    },
    get okData() {
      return okData;
    },
    get errorResult() {
      return errorResult;
    },
  };
}

describe('Artifact MCP tools & WS control handlers', () => {
  async function setup() {
    const repository = new InMemoryBotsRepository();
    const { user, defaultBot } = await repository.createUserWithDefaultBot({
      email: 'alice@example.com',
      passwordHash: 'hash',
      displayName: 'Alice',
    });
    const secondBot = (
      await repository.createDerivedBot({
        userId: user.id,
        name: 'Designer',
        systemPrompt: 'Design specialist',
      })
    ).bot;
    const { user: otherUser, defaultBot: otherBot } =
      await repository.createUserWithDefaultBot({
        email: 'bob@example.com',
        passwordHash: 'hash',
        displayName: 'Bob',
      });

    const registry = new WsConnectionRegistry();
    const broadcasts: Array<{
      userId: string;
      event: string;
      payload: unknown;
    }> = [];
    vi.spyOn(registry, 'broadcastToUser').mockImplementation(
      (userId, event, payload) => {
        broadcasts.push({ userId, event, payload });
        return 1;
      },
    );

    return {
      repository,
      user,
      defaultBot,
      secondBot,
      otherUser,
      otherBot,
      registry,
      broadcasts,
    };
  }

  it('exposes the 7 non-destructive MCP tools and never exposes delete, share, or revoke', () => {
    expect([...ARTIFACT_TOOL_NAMES]).toEqual([
      'artifact_create',
      'artifact_update',
      'artifact_get',
      'artifact_list',
      'artifact_pin',
      'artifact_state_get',
      'artifact_state_patch',
    ]);
    for (const forbidden of ['delete', 'share', 'revoke']) {
      expect(ARTIFACT_ALLOWED_MCP_TOOLS.some((t) => t.includes(forbidden))).toBe(
        false,
      );
    }
  });

  it('supports artifact_state_get and artifact_state_patch with OCC conflict and State-before-Broadcast omitting sourceSessionId/runId', async () => {
    const { repository, user, defaultBot, secondBot, otherUser, registry } =
      await setup();

    const created = await repository.createArtifact({
      userId: user.id,
      title: 'Reading List',
      kind: 'html',
      content: '<h1>Reading List</h1>',
      authorBotId: defaultBot.id,
    });

    const broadcasts: Array<{
      userId: string;
      event: string;
      payload: Record<string, unknown>;
      persistedVersionDuringBroadcast: number | null;
    }> = [];
    vi.spyOn(registry, 'broadcastToUser').mockImplementation(
      (userId, event, payload) => {
        broadcasts.push({
          userId,
          event,
          payload: payload as Record<string, unknown>,
          persistedVersionDuringBroadcast: null,
        });
        return 1;
      },
    );

    const botDispatcher = createArtifactToolDispatcher({
      userId: user.id,
      authorBotId: secondBot.id,
      sourceSessionId: secondBot.id,
      runId: 'run-state-1',
      repository,
      registry,
    });
    const otherUserDispatcher = createArtifactToolDispatcher({
      userId: otherUser.id,
      authorBotId: secondBot.id,
      sourceSessionId: secondBot.id,
      runId: 'run-other-1',
      repository,
      registry,
    });

    // Empty initial state
    const initial = await botDispatcher.invoke('artifact_state_get', {
      artifactId: created.artifact.id,
    });
    expect(initial).toEqual({
      ok: true,
      data: {
        state: {
          artifactId: created.artifact.id,
          version: 0,
          state: {},
          updatedBy: null,
          updatedAt: null,
        },
      },
    });

    // Cross-user isolation
    const foreignGet = await otherUserDispatcher.invoke('artifact_state_get', {
      artifactId: created.artifact.id,
    });
    expect(foreignGet.ok).toBe(false);
    expect(foreignGet.code).toBe('ARTIFACT_NOT_FOUND');

    // Patch state and verify State-before-Broadcast without sourceSessionId/runId
    const callOrder: string[] = [];
    const origPatchState = repository.patchArtifactState.bind(repository);
    vi.spyOn(repository, 'patchArtifactState').mockImplementation(async (input) => {
      const res = await origPatchState(input);
      callOrder.push(`persisted:${res.status === 'ok' ? res.state.version : res.status}`);
      return res;
    });
    vi.spyOn(registry, 'broadcastToUser').mockImplementation(
      (userId, event, payload) => {
        callOrder.push(`broadcast:${event}`);
        broadcasts.push({
          userId,
          event,
          payload: payload as Record<string, unknown>,
          persistedVersionDuringBroadcast: null,
        });
        return 1;
      },
    );

    const patched = await botDispatcher.invoke('artifact_state_patch', {
      artifactId: created.artifact.id,
      patch: { items: ['Dune'], filter: 'all' },
      expectedVersion: 0,
    });
    expect(patched.ok).toBe(true);
    expect((patched.data as { state: { version: number; state: unknown; updatedBy: string } }).state).toMatchObject({
      artifactId: created.artifact.id,
      version: 1,
      state: { items: ['Dune'], filter: 'all' },
      updatedBy: secondBot.id,
    });
    expect(callOrder).toEqual(['persisted:1', 'broadcast:artifacts.state.updated']);

    expect(broadcasts).toHaveLength(1);
    const evt = broadcasts[0]!;
    expect(evt.userId).toBe(user.id);
    expect(evt.event).toBe('artifacts.state.updated');
    expect(evt.payload).not.toHaveProperty('sourceSessionId');
    expect(evt.payload).not.toHaveProperty('runId');
    expect((evt.payload.state as { version: number }).version).toBe(1);

    // OCC conflict does not broadcast and returns current state
    const conflict = await botDispatcher.invoke('artifact_state_patch', {
      artifactId: created.artifact.id,
      patch: { filter: 'stale' },
      expectedVersion: 0,
    });
    expect(conflict.ok).toBe(false);
    expect(conflict.code).toBe('ARTIFACT_STATE_CONFLICT');
    expect(conflict.data).toMatchObject({
      version: 1,
      state: { items: ['Dune'], filter: 'all' },
    });
    expect(broadcasts).toHaveLength(1);
  });

  it('supports cross-Bot create, read, update, list, pin with per-revision authorBotId and metadata-only broadcasts', async () => {
    const { repository, user, defaultBot, secondBot, registry, broadcasts } =
      await setup();

    const bot1Dispatcher = createArtifactToolDispatcher({
      userId: user.id,
      authorBotId: defaultBot.id,
      sourceSessionId: defaultBot.id,
      runId: 'run-1',
      repository,
      registry,
    });
    const bot2Dispatcher = createArtifactToolDispatcher({
      userId: user.id,
      authorBotId: secondBot.id,
      sourceSessionId: secondBot.id,
      runId: 'run-2',
      repository,
      registry,
    });

    const created = await bot1Dispatcher.invoke('artifact_create', {
      title: 'Revenue Chart',
      kind: 'html',
      content: '<h1>v1</h1>',
      summary: 'Initial chart',
    });
    expect(created.ok).toBe(true);
    const createdData = created.data as {
      artifactId: string;
      version: number;
      pinned: boolean;
    };
    expect(createdData.version).toBe(1);
    expect(createdData.pinned).toBe(false);

    // Metadata-only broadcast (never includes content) and carries run context for auto-open
    const createEvent = broadcasts.at(-1);
    expect(createEvent?.event).toBe('artifacts.updated');
    expect(createEvent?.userId).toBe(user.id);
    expect(JSON.stringify(createEvent?.payload)).not.toContain('<h1>v1</h1>');
    expect(createEvent?.payload).toMatchObject({
      sourceSessionId: defaultBot.id,
      runId: 'run-1',
    });

    // Second Bot under the same user updates the same artifact
    const updated = await bot2Dispatcher.invoke('artifact_update', {
      artifactId: createdData.artifactId,
      content: '<h1>v2</h1>',
      summary: 'Refined layout',
    });
    expect(updated.ok).toBe(true);
    expect((updated.data as { version: number }).version).toBe(2);
    const updateEvent = broadcasts.at(-1);
    expect(updateEvent?.payload).toMatchObject({
      sourceSessionId: secondBot.id,
      runId: 'run-2',
    });

    // Verify provenance across revisions
    const v1 = await bot2Dispatcher.invoke('artifact_get', {
      artifactId: createdData.artifactId,
      version: 1,
    });
    const v2 = await bot1Dispatcher.invoke('artifact_get', {
      artifactId: createdData.artifactId,
    });
    expect(v1.ok).toBe(true);
    expect(v2.ok).toBe(true);
    expect(
      (v1.data as { revision: { authorBotId: string; content: string } })
        .revision,
    ).toMatchObject({
      authorBotId: defaultBot.id,
      content: '<h1>v1</h1>',
    });
    expect(
      (
        v2.data as {
          artifact: { creatorBotId: string; lastAuthorBotId: string };
          revision: { authorBotId: string; content: string };
          availableVersions: number[];
        }
      ),
    ).toMatchObject({
      artifact: {
        creatorBotId: defaultBot.id,
        lastAuthorBotId: secondBot.id,
      },
      revision: {
        authorBotId: secondBot.id,
        content: '<h1>v2</h1>',
      },
      availableVersions: [1, 2],
    });

    // Pin via Bot 2 and verify artifact_list(pinnedOnly: true)
    const pinned = await bot2Dispatcher.invoke('artifact_pin', {
      artifactId: createdData.artifactId,
      pinned: true,
    });
    expect(pinned.ok).toBe(true);
    // Pinning/unpinning via Bot tool MUST omit runId/sourceSessionId so it never triggers auto-open
    const pinEvent = broadcasts.at(-1);
    expect(pinEvent?.event).toBe('artifacts.updated');
    expect(pinEvent?.payload).not.toHaveProperty('runId');
    expect(pinEvent?.payload).not.toHaveProperty('sourceSessionId');

    const listed = await bot1Dispatcher.invoke('artifact_list', {
      pinnedOnly: true,
    });
    expect(listed.ok).toBe(true);
    expect(
      (listed.data as { artifacts: Array<{ id: string; pinned: boolean }> })
        .artifacts,
    ).toHaveLength(1);
  });

  it('rejects invalid kinds and content exceeding 256 KB UTF-8 bytes', async () => {
    const { repository, user, defaultBot, registry } = await setup();
    const dispatcher = createArtifactToolDispatcher({
      userId: user.id,
      authorBotId: defaultBot.id,
      sourceSessionId: defaultBot.id,
      repository,
      registry,
    });

    const badKind = await dispatcher.invoke('artifact_create', {
      title: 'Bad',
      kind: 'javascript',
      content: 'alert(1)',
    });
    expect(badKind.ok).toBe(false);
    expect(badKind.code).toBe('ARTIFACT_INVALID_KIND');

    const tooBig = '中'.repeat(Math.floor(ARTIFACT_MAX_CONTENT_BYTES / 3) + 1);
    const overLimit = await dispatcher.invoke('artifact_create', {
      title: 'Huge',
      kind: 'markdown',
      content: tooBig,
    });
    expect(overLimit.ok).toBe(false);
    expect(overLimit.code).toBe('ARTIFACT_CONTENT_TOO_LARGE');
  });

  it('automatically prunes revisions beyond the 50-revision retention cap', async () => {
    const { repository, user, defaultBot, registry } = await setup();
    const dispatcher = createArtifactToolDispatcher({
      userId: user.id,
      authorBotId: defaultBot.id,
      sourceSessionId: defaultBot.id,
      repository,
      registry,
    });

    const created = await dispatcher.invoke('artifact_create', {
      title: 'Rolling Report',
      kind: 'markdown',
      content: 'v1',
    });
    const artifactId = (created.data as { artifactId: string }).artifactId;

    for (let v = 2; v <= ARTIFACT_MAX_REVISIONS + 5; v += 1) {
      const res = await dispatcher.invoke('artifact_update', {
        artifactId,
        content: `v${v}`,
      });
      expect(res.ok).toBe(true);
    }

    const latest = await dispatcher.invoke('artifact_get', { artifactId });
    expect(latest.ok).toBe(true);
    const available = (latest.data as { availableVersions: number[] })
      .availableVersions;
    expect(available).toHaveLength(ARTIFACT_MAX_REVISIONS);
    expect(available[0]).toBe(6);
    expect(available.at(-1)).toBe(ARTIFACT_MAX_REVISIONS + 5);

    const pruned = await dispatcher.invoke('artifact_get', {
      artifactId,
      version: 1,
    });
    expect(pruned.ok).toBe(false);
    expect(pruned.code).toBe('ARTIFACT_VERSION_NOT_FOUND');
  });

  it('enforces State-before-Broadcast on mutations and supports WS RPC handlers with cross-user isolation', async () => {
    const { repository, user, defaultBot, otherUser, registry } = await setup();

    let observedPinnedDuringBroadcast: boolean | undefined;
    let observedDeletedDuringBroadcast: string | undefined;
    vi.spyOn(registry, 'broadcastToUser').mockImplementation(
      (_userId, event, payload) => {
        if (event === 'artifacts.updated') {
          const p = payload as { artifact: { id: string; pinned: boolean } };
          expect(JSON.stringify(payload)).not.toContain('<svg>');
          observedPinnedDuringBroadcast = p.artifact.pinned;
        }
        if (event === 'artifacts.deleted') {
          observedDeletedDuringBroadcast = (payload as { artifactId: string })
            .artifactId;
        }
        return 1;
      },
    );

    const created = await repository.createArtifact({
      userId: user.id,
      title: 'Icon',
      kind: 'svg',
      content: '<svg></svg>',
      authorBotId: defaultBot.id,
      sourceSessionId: defaultBot.id,
    });

    // WS pin verifies persistence settled before broadcast
    const pinCall = createWsReply({
      artifactId: created.artifact.id,
      pinned: true,
    });
    await handleArtifactsPin({
      conn: { userId: user.id },
      repository,
      registry,
      reply: pinCall.reply as never,
    });
    expect(pinCall.errorResult).toBeNull();
    expect(observedPinnedDuringBroadcast).toBe(true);
    const persistedAfterPin = await repository.getArtifactForUser(
      user.id,
      created.artifact.id,
    );
    expect(persistedAfterPin.status).toBe('ok');
    if (persistedAfterPin.status === 'ok') {
      expect(persistedAfterPin.detail.artifact.pinned).toBe(true);
    }

    // WS list returns metadata only (no content field)
    const listCall = createWsReply({ pinnedOnly: true });
    await handleArtifactsList({
      conn: { userId: user.id },
      repository,
      registry,
      reply: listCall.reply as never,
    });
    expect(JSON.stringify(listCall.okData)).not.toContain('<svg>');

    // Cross-user isolation: otherUser cannot get, pin, or delete
    const otherGet = createWsReply({ artifactId: created.artifact.id });
    await handleArtifactsGet({
      conn: { userId: otherUser.id },
      repository,
      registry,
      reply: otherGet.reply as never,
    });
    expect(otherGet.errorResult?.code).toBe('ARTIFACT_NOT_FOUND');

    const otherDel = createWsReply({ artifactId: created.artifact.id });
    await handleArtifactsDelete({
      conn: { userId: otherUser.id },
      repository,
      registry,
      reply: otherDel.reply as never,
    });
    expect(otherDel.errorResult?.code).toBe('ARTIFACT_NOT_FOUND');

    // Owner deletes via WS
    const delCall = createWsReply({ artifactId: created.artifact.id });
    await handleArtifactsDelete({
      conn: { userId: user.id },
      repository,
      registry,
      reply: delCall.reply as never,
    });
    expect(delCall.errorResult).toBeNull();
    expect(observedDeletedDuringBroadcast).toBe(created.artifact.id);
    expect(
      await repository.getArtifactForUser(user.id, created.artifact.id),
    ).toEqual({ status: 'not_found' });
  });

  it('preserves artifacts when their originating Thread (Bot) or Group is deleted', async () => {
    const { repository, user, defaultBot, secondBot, registry } = await setup();

    const group = await repository.createGroup({
      userId: user.id,
      name: 'Temp Group',
      memberBotIds: [defaultBot.id, secondBot.id],
    });

    const fromBot = await repository.createArtifact({
      userId: user.id,
      title: 'From Derived Bot',
      kind: 'mermaid',
      content: 'graph TD; A-->B;',
      authorBotId: secondBot.id,
      sourceSessionId: secondBot.id,
      pinned: true,
    });
    const fromGroup = await repository.createArtifact({
      userId: user.id,
      title: 'From Group',
      kind: 'markdown',
      content: '# Notes',
      authorBotId: defaultBot.id,
      sourceSessionId: group.id,
      pinned: true,
    });

    const selfConfig = createSelfConfigToolDispatcher({
      userId: user.id,
      currentBotId: defaultBot.id,
      repository,
      registry,
    });
    expect(
      (
        await selfConfig.invoke('delete_bot', {
          botId: secondBot.id,
          userConfirmed: true,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await selfConfig.invoke('delete_group', {
          groupId: group.id,
          userConfirmed: true,
        })
      ).ok,
    ).toBe(true);

    // Both artifacts still exist and are readable
    expect(
      (await repository.getArtifactForUser(user.id, fromBot.artifact.id)).status,
    ).toBe('ok');
    expect(
      (await repository.getArtifactForUser(user.id, fromGroup.artifact.id))
        .status,
    ).toBe('ok');
  });
});
