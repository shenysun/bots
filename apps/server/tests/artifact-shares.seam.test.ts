import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ErrorCode } from '@bots/protocol';
import { InMemoryBotsRepository } from '../src/repositories/memory-repository.js';
import {
  ARTIFACT_SHARE_OUTER_CSP,
  createBoundedIpRateLimiter,
  registerArtifactShareRoutes,
} from '../src/routes/artifact-shares.js';
import {
  handleArtifactsShareCreate,
  handleArtifactsShareGet,
  handleArtifactsShareRevoke,
  type ArtifactHandlerContext,
} from '../src/ws/artifact-handlers.js';
import type { WsConnectionRegistry } from '../src/ws/connection.js';

function createHandlerHarness(
  params: unknown,
  userId: string,
  repo: InMemoryBotsRepository,
) {
  const ok = vi.fn();
  const error = vi.fn<
    (code: ErrorCode, message: string, details?: unknown) => void
  >();
  const broadcastToUser = vi.fn();
  const ctx: ArtifactHandlerContext = {
    conn: { userId },
    repository: repo,
    registry: { broadcastToUser } as unknown as WsConnectionRegistry,
    buildArtifactShareUrlForToken: (token) =>
      `https://bots.example.com/api/shared/artifacts/${encodeURIComponent(token)}`,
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

describe('artifact share WS handlers and HTTP route seam', () => {
  const apps: ReturnType<typeof Fastify>[] = [];
  const repos: InMemoryBotsRepository[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()?.close();
    }
    while (repos.length > 0) {
      await repos.pop()?.close();
    }
  });

  async function setup(options?: { maxRequests?: number; windowMs?: number }) {
    const repo = new InMemoryBotsRepository();
    repos.push(repo);
    const app = Fastify();
    apps.push(app);
    registerArtifactShareRoutes(app, {
      repository: repo,
      rateLimit: options,
    });
    const { user, defaultBot } = await repo.createUserWithDefaultBot({
      email: 'share-route@bots.local',
      passwordHash: 'hash',
      displayName: 'Share Route',
    });
    return { app, repo, user, defaultBot };
  }

  it('handles WS get/create/revoke, rejects non-html, escapes breakout payloads, sets security headers, and invalidates rotated/revoked URLs', async () => {
    const { app, repo, user, defaultBot } = await setup();

    const htmlArtifact = await repo.createArtifact({
      userId: user.id,
      title: 'Breakout Test',
      kind: 'html',
      content: '<h1>Safe</h1><div data-evil="\\"></iframe><script>alert(1)</script>"></div>',
      authorBotId: defaultBot.id,
    });
    const svgArtifact = await repo.createArtifact({
      userId: user.id,
      title: 'Logo',
      kind: 'svg',
      content: '<svg></svg>',
      authorBotId: defaultBot.id,
    });

    await repo.patchArtifactState({
      userId: user.id,
      artifactId: htmlArtifact.artifact.id,
      patch: { label: 'frozen-label' },
      updatedBy: user.id,
    });

    // Non-html create rejected
    const badCreate = createHandlerHarness(
      { artifactId: svgArtifact.artifact.id },
      user.id,
      repo,
    );
    await handleArtifactsShareCreate(badCreate.ctx);
    expect(badCreate.ok).not.toHaveBeenCalled();
    expect(badCreate.error).toHaveBeenCalledWith(
      'ARTIFACT_SHARE_UNSUPPORTED_KIND',
      expect.any(String),
    );

    // Get before create returns null
    const getBefore = createHandlerHarness(
      { artifactId: htmlArtifact.artifact.id },
      user.id,
      repo,
    );
    await handleArtifactsShareGet(getBefore.ctx);
    expect(getBefore.ok).toHaveBeenCalledWith({ share: null });

    // Create first share link
    const create1 = createHandlerHarness(
      { artifactId: htmlArtifact.artifact.id },
      user.id,
      repo,
    );
    await handleArtifactsShareCreate(create1.ctx);
    expect(create1.ok).toHaveBeenCalledTimes(1);
    const { share: share1, url: url1 } = create1.ok.mock.calls[0]![0] as {
      share: { artifactId: string; tokenPrefix: string; snapshotVersion: number };
      url: string;
    };
    expect(url1).toMatch(/^https:\/\/bots\.example\.com\/api\/shared\/artifacts\/shr_/);
    const token1 = new URL(url1).pathname.split('/').pop()!;
    expect(share1.tokenPrefix).toBe(token1.slice(0, 12));

    // Fetch served HTML page and assert security headers + attribute encoding
    const res1 = await app.inject({
      method: 'GET',
      url: `/api/shared/artifacts/${token1}`,
    });
    expect(res1.statusCode).toBe(200);
    expect(res1.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(res1.headers['referrer-policy']).toBe('no-referrer');
    expect(res1.headers['x-content-type-options']).toBe('nosniff');
    expect(res1.headers['cache-control']).toBe('no-store');
    expect(res1.headers['content-security-policy']).toBe(ARTIFACT_SHARE_OUTER_CSP);

    const body = res1.body;
    expect(body).toContain('sandbox="allow-scripts"');
    expect(body).not.toContain('allow-same-origin');
    expect(body).toContain('referrerpolicy="no-referrer"');
    // Breakout payload must be HTML-attribute-encoded inside srcdoc="..."
    expect(body).not.toContain('"></iframe><script>alert(1)</script>');
    expect(body).toContain('&quot;&gt;&lt;/iframe&gt;&lt;script&gt;alert(1)&lt;/script&gt;');
    // Must contain only the single outer iframe wrapper
    expect(body.match(/<iframe\b/gi)?.length).toBe(1);
    expect(body.match(/<script\b/gi)?.length ?? 0).toBe(0);

    // Rotate invalidates token1 immediately
    const create2 = createHandlerHarness(
      { artifactId: htmlArtifact.artifact.id },
      user.id,
      repo,
    );
    await handleArtifactsShareCreate(create2.ctx);
    const { url: url2 } = create2.ok.mock.calls[0]![0] as { url: string };
    const token2 = new URL(url2).pathname.split('/').pop()!;
    expect(token2).not.toBe(token1);

    const oldRes = await app.inject({
      method: 'GET',
      url: `/api/shared/artifacts/${token1}`,
    });
    expect(oldRes.statusCode).toBe(404);
    expect(oldRes.headers['referrer-policy']).toBe('no-referrer');
    expect(oldRes.headers['cache-control']).toBe('no-store');

    const newRes = await app.inject({
      method: 'GET',
      url: `/api/shared/artifacts/${token2}`,
    });
    expect(newRes.statusCode).toBe(200);

    // Revoke returns 200 ok, subsequent GET returns 404, second revoke returns ARTIFACT_SHARE_NOT_FOUND
    const revoke1 = createHandlerHarness(
      { artifactId: htmlArtifact.artifact.id },
      user.id,
      repo,
    );
    await handleArtifactsShareRevoke(revoke1.ctx);
    expect(revoke1.ok).toHaveBeenCalledWith({
      revoked: true,
      artifactId: htmlArtifact.artifact.id,
    });

    const afterRevoke = await app.inject({
      method: 'GET',
      url: `/api/shared/artifacts/${token2}`,
    });
    expect(afterRevoke.statusCode).toBe(404);

    const revoke2 = createHandlerHarness(
      { artifactId: htmlArtifact.artifact.id },
      user.id,
      repo,
    );
    await handleArtifactsShareRevoke(revoke2.ctx);
    expect(revoke2.error).toHaveBeenCalledWith(
      'ARTIFACT_SHARE_NOT_FOUND',
      expect.any(String),
    );
  });

  it('enforces bounded IP rate limiting returning HTTP 429 RATE_LIMITED', async () => {
    const { app } = await setup({ maxRequests: 2, windowMs: 60_000 });

    const r1 = await app.inject({
      method: 'GET',
      url: '/api/shared/artifacts/shr_invalid_1',
      remoteAddress: '203.0.113.10',
    });
    const r2 = await app.inject({
      method: 'GET',
      url: '/api/shared/artifacts/shr_invalid_2',
      remoteAddress: '203.0.113.10',
    });
    const r3 = await app.inject({
      method: 'GET',
      url: '/api/shared/artifacts/shr_invalid_3',
      remoteAddress: '203.0.113.10',
    });
    expect(r1.statusCode).toBe(404);
    expect(r2.statusCode).toBe(404);
    expect(r3.statusCode).toBe(429);
    expect(r3.json()).toMatchObject({
      error: { code: 'RATE_LIMITED' },
    });
    expect(r3.headers['referrer-policy']).toBe('no-referrer');
    expect(r3.headers['cache-control']).toBe('no-store');

    // Different IP still allowed
    const otherIp = await app.inject({
      method: 'GET',
      url: '/api/shared/artifacts/shr_invalid_4',
      remoteAddress: '203.0.113.11',
    });
    expect(otherIp.statusCode).toBe(404);

    // Map cap evicts oldest entry when maxTrackedIps is reached
    const allow = createBoundedIpRateLimiter({
      maxRequests: 1,
      windowMs: 60_000,
      maxTrackedIps: 2,
    });
    expect(allow('1.1.1.1')).toBe(true);
    expect(allow('1.1.1.1')).toBe(false);
    expect(allow('2.2.2.2')).toBe(true);
    expect(allow('3.3.3.3')).toBe(true); // evicts 1.1.1.1
    expect(allow('1.1.1.1')).toBe(true);
  });
});
