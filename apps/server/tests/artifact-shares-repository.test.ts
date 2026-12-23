import { randomUUID } from 'node:crypto';
import { ARTIFACT_MAX_REVISIONS } from '@bots/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildArtifactShareUrl,
  generateArtifactShareToken,
  hashArtifactShareToken,
  verifyArtifactShareToken,
} from '../src/artifacts/share-token.js';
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

describe('artifact share token helper', () => {
  it('generates shr_ tokens, hashes deterministically, verifies with timingSafeEqual, and builds URLs', () => {
    const generated = generateArtifactShareToken();
    expect(generated.token.startsWith('shr_')).toBe(true);
    expect(generated.tokenPrefix).toBe(generated.token.slice(0, 12));
    expect(generated.tokenHash).toBe(hashArtifactShareToken(generated.token));
    expect(generated.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyArtifactShareToken(generated.token, generated.tokenHash)).toBe(true);
    expect(verifyArtifactShareToken(`${generated.token}x`, generated.tokenHash)).toBe(false);
    expect(verifyArtifactShareToken('', generated.tokenHash)).toBe(false);

    expect(
      buildArtifactShareUrl(generated.token, {
        publicBaseUrl: 'https://bots.example.com///',
      }),
    ).toBe(`https://bots.example.com/api/shared/artifacts/${generated.token}`);
    expect(buildArtifactShareUrl(generated.token, { fallbackPort: 4567 })).toBe(
      `http://127.0.0.1:4567/api/shared/artifacts/${generated.token}`,
    );
  });
});

describe.each(repoBackends)('Artifact Shares Repository Parity ($label)', ({ createRepo }) => {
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

  it('supports create, replace (rotate), revoke, 404, non-html rejection, and cross-user isolation', async () => {
    const repo = makeRepo();
    const { user: alice, defaultBot: aliceBot } = await repo.createUserWithDefaultBot({
      email: `alice-share-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Alice',
    });
    const { user: bob } = await repo.createUserWithDefaultBot({
      email: `bob-share-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Bob',
    });

    const htmlArtifact = await repo.createArtifact({
      userId: alice.id,
      title: 'Shared App',
      kind: 'html',
      content: '<h1>Original</h1>',
      authorBotId: aliceBot.id,
    });
    const mdArtifact = await repo.createArtifact({
      userId: alice.id,
      title: 'Notes',
      kind: 'markdown',
      content: '# Hello',
      authorBotId: aliceBot.id,
    });

    // Unshared artifact returns { status: 'ok', share: null }
    expect(await repo.getShare(alice.id, htmlArtifact.artifact.id)).toEqual({
      status: 'ok',
      share: null,
    });
    // Cross-user isolation
    expect(await repo.getShare(bob.id, htmlArtifact.artifact.id)).toEqual({
      status: 'not_found',
    });
    expect(
      await repo.revokeShare(alice.id, htmlArtifact.artifact.id),
    ).toEqual({ status: 'share_not_found' });

    // Non-html rejected
    const tokMd = generateArtifactShareToken();
    const mdRes = await repo.createOrReplaceShare({
      userId: alice.id,
      artifactId: mdArtifact.artifact.id,
      tokenHash: tokMd.tokenHash,
      tokenPrefix: tokMd.tokenPrefix,
    });
    expect(mdRes).toEqual({ status: 'unsupported_kind', kind: 'markdown' });

    // Foreign user cannot create or revoke share
    const tokForeign = generateArtifactShareToken();
    expect(
      await repo.createOrReplaceShare({
        userId: bob.id,
        artifactId: htmlArtifact.artifact.id,
        tokenHash: tokForeign.tokenHash,
        tokenPrefix: tokForeign.tokenPrefix,
      }),
    ).toEqual({ status: 'not_found' });
    expect(await repo.revokeShare(bob.id, htmlArtifact.artifact.id)).toEqual({
      status: 'not_found',
    });

    // Seed state and create share
    await repo.patchArtifactState({
      userId: alice.id,
      artifactId: htmlArtifact.artifact.id,
      patch: { count: 7 },
      updatedBy: alice.id,
    });
    const tok1 = generateArtifactShareToken();
    const created1 = await repo.createOrReplaceShare({
      userId: alice.id,
      artifactId: htmlArtifact.artifact.id,
      tokenHash: tok1.tokenHash,
      tokenPrefix: tok1.tokenPrefix,
    });
    expect(created1.status).toBe('ok');
    if (created1.status !== 'ok') return;
    expect(created1.share.tokenPrefix).toBe(tok1.tokenPrefix);
    expect(created1.share.snapshotVersion).toBe(1);

    // Rotate replaces row and invalidates old token hash
    const tok2 = generateArtifactShareToken();
    const created2 = await repo.createOrReplaceShare({
      userId: alice.id,
      artifactId: htmlArtifact.artifact.id,
      tokenHash: tok2.tokenHash,
      tokenPrefix: tok2.tokenPrefix,
    });
    expect(created2.status).toBe('ok');
    expect(await repo.resolveShareByTokenHash(tok1.tokenHash)).toBeNull();
    const resolved2 = await repo.resolveShareByTokenHash(tok2.tokenHash);
    expect(resolved2?.tokenHash).toBe(tok2.tokenHash);
    expect(resolved2?.snapshotContent).toBe('<h1>Original</h1>');
    expect(JSON.parse(resolved2?.snapshotStateJson ?? '{}')).toEqual({ count: 7 });

    // Revoke physically deletes row
    expect(await repo.revokeShare(alice.id, htmlArtifact.artifact.id)).toEqual({
      status: 'ok',
    });
    expect(await repo.resolveShareByTokenHash(tok2.tokenHash)).toBeNull();
    expect(await repo.getShare(alice.id, htmlArtifact.artifact.id)).toEqual({
      status: 'ok',
      share: null,
    });
  });

  it('freezes snapshot across 50+ revision updates and cascades delete with zero orphans', async () => {
    const repo = makeRepo();
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: `freeze-${randomUUID()}@bots.local`,
      passwordHash: 'hash',
      displayName: 'Freeze',
    });

    const artifact = await repo.createArtifact({
      userId: user.id,
      title: 'Frozen Space',
      kind: 'html',
      content: '<h1>Snapshot v1</h1>',
      authorBotId: defaultBot.id,
    });
    await repo.patchArtifactState({
      userId: user.id,
      artifactId: artifact.artifact.id,
      patch: { score: 100 },
      updatedBy: user.id,
    });

    const tok = generateArtifactShareToken();
    const shareRes = await repo.createOrReplaceShare({
      userId: user.id,
      artifactId: artifact.artifact.id,
      tokenHash: tok.tokenHash,
      tokenPrefix: tok.tokenPrefix,
    });
    expect(shareRes.status).toBe('ok');

    // Push past 50-revision pruning threshold and mutate live state
    for (let i = 2; i <= ARTIFACT_MAX_REVISIONS + 5; i += 1) {
      await repo.updateArtifact({
        userId: user.id,
        artifactId: artifact.artifact.id,
        content: `<h1>Private v${i}</h1>`,
        authorBotId: defaultBot.id,
      });
    }
    await repo.patchArtifactState({
      userId: user.id,
      artifactId: artifact.artifact.id,
      patch: { score: 999, secret: true },
      updatedBy: user.id,
    });

    const resolved = await repo.resolveShareByTokenHash(tok.tokenHash);
    expect(resolved?.snapshotVersion).toBe(1);
    expect(resolved?.snapshotContent).toBe('<h1>Snapshot v1</h1>');
    expect(JSON.parse(resolved?.snapshotStateJson ?? '{}')).toEqual({ score: 100 });

    // Deleting parent artifact cascades share deletion cleanly
    expect(await repo.deleteArtifactForUser(user.id, artifact.artifact.id)).toBe(true);
    expect(await repo.resolveShareByTokenHash(tok.tokenHash)).toBeNull();
  });
});
