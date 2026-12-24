import { randomUUID } from 'node:crypto';
import {
  ARTIFACT_MAX_REVISIONS,
  ARTIFACT_STATE_MAX_BYTES,
  ARTIFACT_STATE_MAX_DEPTH,
} from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import { MySqlBotsRepository } from '../src/repositories/mysql-repository.js';
import type { BotsRepository } from '../src/repositories/types.js';

const mysqlTestUrl = process.env.BOTS_TEST_MYSQL_URL;
const repoBackends: Array<{
  label: string;
  createRepo: () => BotsRepository;
}> = [
  { label: 'InMemoryBotsRepository', createRepo: () => new InMemoryBotsRepository() },
  ...(mysqlTestUrl
    ? [
        {
          label: 'MySqlBotsRepository',
          createRepo: () => new MySqlBotsRepository(mysqlTestUrl),
        },
      ]
    : []),
];

describe.each(repoBackends)('Artifact State Repository Parity ($label)', ({ createRepo }) => {
  const repos: BotsRepository[] = [];

  function makeRepo(): BotsRepository {
    const repo = createRepo();
    repos.push(repo);
    return repo;
  }

  afterEach(async () => {
    while (repos.length > 0) {
      await repos.pop()?.close();
    }
  });

  it('returns default empty state for unwritten artifacts and null for missing or foreign artifacts', async () => {
    const repo = makeRepo();
    const { user: alice, defaultBot: aliceBot } = await repo.createUserWithDefaultBot({
      email: `alice-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Alice',
    });
    const { user: bob } = await repo.createUserWithDefaultBot({
      email: `bob-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Bob',
    });

    const created = await repo.createArtifact({
      userId: alice.id,
      title: 'Habit Tracker',
      kind: 'html',
      content: '<h1>Habits</h1>',
      authorBotId: aliceBot.id,
    });

    expect(await repo.getArtifactState(alice.id, created.artifact.id)).toEqual({
      artifactId: created.artifact.id,
      version: 0,
      state: {},
      updatedBy: null,
      updatedAt: null,
    });

    expect(await repo.getArtifactState(bob.id, created.artifact.id)).toBeNull();
    expect(await repo.getArtifactState(alice.id, 'does-not-exist')).toBeNull();
  });

  it('patches state with RFC 7396 merge semantics, monotonic versioning, and OCC conflict detection', async () => {
    const repo = makeRepo();
    const { user: alice, defaultBot: aliceBot } = await repo.createUserWithDefaultBot({
      email: `alice-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Alice',
    });
    const { user: bob } = await repo.createUserWithDefaultBot({
      email: `bob-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Bob',
    });

    const created = await repo.createArtifact({
      userId: alice.id,
      title: 'Budget',
      kind: 'html',
      content: '<h1>Budget</h1>',
      authorBotId: aliceBot.id,
    });

    // Cross-user isolation
    const foreign = await repo.patchArtifactState({
      userId: bob.id,
      artifactId: created.artifact.id,
      patch: { hacked: true },
      updatedBy: bob.id,
    });
    expect(foreign.status).toBe('not_found');

    // First write (upsert from version 0 -> 1)
    const first = await repo.patchArtifactState({
      userId: alice.id,
      artifactId: created.artifact.id,
      patch: { items: ['rent'], meta: { currency: 'USD', note: 'drop-me' } },
      expectedVersion: 0,
      updatedBy: alice.id,
    });
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') return;
    expect(first.state.version).toBe(1);
    expect(first.state.updatedBy).toBe(alice.id);
    expect(first.state.updatedAt).toBeTruthy();
    expect(first.state.state).toEqual({
      items: ['rent'],
      meta: { currency: 'USD', note: 'drop-me' },
    });

    // Mutating returned object must not corrupt stored state (CODING_STANDARDS §3)
    first.state.state.mutated = true;

    // Stale expectedVersion returns conflict with current version and state
    const conflict = await repo.patchArtifactState({
      userId: alice.id,
      artifactId: created.artifact.id,
      patch: { items: ['stale'] },
      expectedVersion: 0,
      updatedBy: aliceBot.id,
    });
    expect(conflict.status).toBe('conflict');
    if (conflict.status !== 'conflict') return;
    expect(conflict.current.version).toBe(1);
    expect(conflict.current.state).toEqual({
      items: ['rent'],
      meta: { currency: 'USD', note: 'drop-me' },
    });

    // Second patch merges nested keys and deletes nulls
    const second = await repo.patchArtifactState({
      userId: alice.id,
      artifactId: created.artifact.id,
      patch: { meta: { note: null, locked: true }, total: 1200 },
      expectedVersion: 1,
      updatedBy: aliceBot.id,
    });
    expect(second.status).toBe('ok');
    if (second.status !== 'ok') return;
    expect(second.state.version).toBe(2);
    expect(second.state.state).toEqual({
      items: ['rent'],
      meta: { currency: 'USD', locked: true },
      total: 1200,
    });
  });

  it('rejects oversized or over-deep patches without mutating saved state', async () => {
    const repo = makeRepo();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `bounds-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Bounds',
    });

    const created = await repo.createArtifact({
      userId: user.id,
      title: 'Bounds Test',
      kind: 'html',
      content: '<h1>Bounds</h1>',
      authorBotId: defaultBot.id,
    });

    let tooDeep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < ARTIFACT_STATE_MAX_DEPTH; i += 1) {
      tooDeep = { n: tooDeep };
    }
    const invalidRes = await repo.patchArtifactState({
      userId: user.id,
      artifactId: created.artifact.id,
      patch: tooDeep,
      updatedBy: user.id,
    });
    expect(invalidRes.status).toBe('invalid');

    const tooLargeRes = await repo.patchArtifactState({
      userId: user.id,
      artifactId: created.artifact.id,
      patch: { data: 'a'.repeat(ARTIFACT_STATE_MAX_BYTES + 1) },
      updatedBy: user.id,
    });
    expect(tooLargeRes.status).toBe('too_large');

    const after = await repo.getArtifactState(user.id, created.artifact.id);
    expect(after?.version).toBe(0);
    expect(after?.state).toEqual({});
  });

  it('preserves state across 50-revision pruning and handles concurrent patch/delete cleanly', async () => {
    const repo = makeRepo();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `prune-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Prune',
    });

    const created = await repo.createArtifact({
      userId: user.id,
      title: 'Long-lived Space',
      kind: 'html',
      content: '<h1>v1</h1>',
      authorBotId: defaultBot.id,
    });

    await repo.patchArtifactState({
      userId: user.id,
      artifactId: created.artifact.id,
      patch: { streak: 42 },
      updatedBy: user.id,
    });

    // Update past 50-revision pruning threshold
    for (let i = 2; i <= ARTIFACT_MAX_REVISIONS + 5; i += 1) {
      await repo.updateArtifact({
        userId: user.id,
        artifactId: created.artifact.id,
        content: `<h1>v${i}</h1>`,
        authorBotId: defaultBot.id,
      });
    }

    const surviving = await repo.getArtifactState(user.id, created.artifact.id);
    expect(surviving?.version).toBe(1);
    expect(surviving?.state).toEqual({ streak: 42 });

    // Concurrent first-time patches on a fresh artifact serialize cleanly
    const fresh = await repo.createArtifact({
      userId: user.id,
      title: 'Concurrent Space',
      kind: 'html',
      content: '<h1>Fresh</h1>',
      authorBotId: defaultBot.id,
    });
    const [p1, p2] = await Promise.all([
      repo.patchArtifactState({
        userId: user.id,
        artifactId: fresh.artifact.id,
        patch: { a: 1 },
        updatedBy: user.id,
      }),
      repo.patchArtifactState({
        userId: user.id,
        artifactId: fresh.artifact.id,
        patch: { b: 2 },
        updatedBy: defaultBot.id,
      }),
    ]);
    expect(p1.status).toBe('ok');
    expect(p2.status).toBe('ok');
    const merged = await repo.getArtifactState(user.id, fresh.artifact.id);
    expect(merged?.version).toBe(2);
    expect(merged?.state).toEqual({ a: 1, b: 2 });

    // Delete cascades state cleanly (zero orphans)
    expect(await repo.deleteArtifactForUser(user.id, created.artifact.id)).toBe(true);
    expect(await repo.getArtifactState(user.id, created.artifact.id)).toBeNull();
  });
});
