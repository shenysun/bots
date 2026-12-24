import {
  buildSandboxedHtmlSrcdoc,
  isPlainJsonObject,
  type ArtifactStateDto,
  type JsonObject,
} from '@bots/protocol';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  hashArtifactShareToken,
  verifyArtifactShareToken,
} from '../artifacts/share-token.js';
import type { BotsRepository } from '../repositories/types.js';
import { sendHttpError } from './auth.js';

export const ARTIFACT_SHARE_OUTER_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; frame-ancestors 'none';";

export interface ArtifactShareRateLimitOptions {
  readonly maxRequests?: number;
  readonly windowMs?: number;
  readonly maxTrackedIps?: number;
  readonly nowMs?: () => number;
}

export interface ArtifactShareRouteDeps {
  readonly repository: BotsRepository;
  readonly rateLimit?: ArtifactShareRateLimitOptions;
}

interface RateLimitBucket {
  count: number;
  resetAt: number;
}

/**
 * Bounded per-IP fixed-window rate limiter. Caps map size with oldest-key
 * eviction so random invalid tokens / spoofed IPs cannot exhaust memory.
 */
export function createBoundedIpRateLimiter(
  options: ArtifactShareRateLimitOptions = {},
): (ip: string) => boolean {
  const maxRequests = options.maxRequests ?? 60;
  const windowMs = options.windowMs ?? 60_000;
  const maxTrackedIps = options.maxTrackedIps ?? 10_000;
  const nowMs = options.nowMs ?? Date.now;
  const buckets = new Map<string, RateLimitBucket>();

  return (ip: string): boolean => {
    const now = nowMs();
    const key = ip || 'unknown';
    const existing = buckets.get(key);
    if (!existing || now >= existing.resetAt) {
      if (existing) {
        buckets.delete(key);
      } else if (buckets.size >= maxTrackedIps) {
        const oldestKey = buckets.keys().next().value;
        if (oldestKey !== undefined) {
          buckets.delete(oldestKey);
        }
      }
      buckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (existing.count >= maxRequests) {
      return false;
    }
    existing.count += 1;
    return true;
  };
}

export function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function setSecurityHeaders(reply: FastifyReply): void {
  reply.header('Referrer-Policy', 'no-referrer');
  reply.header('X-Content-Type-Options', 'nosniff');
  reply.header('Cache-Control', 'no-store');
}

function parseSnapshotState(rawJson: string): JsonObject {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return isPlainJsonObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function buildSharedArtifactShellHtml(srcdoc: string): string {
  const encodedSrcdoc = escapeHtmlAttribute(srcdoc);
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Shared Artifact</title><style>html,body,iframe{margin:0;padding:0;border:0;width:100%;height:100%;display:block;overflow:hidden;background:#fff;}</style></head><body><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${encodedSrcdoc}"></iframe></body></html>`;
}

export function registerArtifactShareRoutes(
  app: FastifyInstance,
  deps: ArtifactShareRouteDeps,
): void {
  const allowIp = createBoundedIpRateLimiter(deps.rateLimit);

  app.get<{ Params: { token: string } }>(
    '/api/shared/artifacts/:token',
    async (request, reply) => {
      setSecurityHeaders(reply);

      if (!allowIp(request.ip)) {
        return sendHttpError(
          reply,
          429,
          'RATE_LIMITED',
          'Too many requests. Please try again later.',
        );
      }

      const token = request.params.token?.trim();
      if (!token) {
        return sendHttpError(
          reply,
          404,
          'ARTIFACT_SHARE_NOT_FOUND',
          'Share link not found',
        );
      }

      const tokenHash = hashArtifactShareToken(token);
      const share = await deps.repository.resolveShareByTokenHash(tokenHash);
      if (!share || !verifyArtifactShareToken(token, share.tokenHash)) {
        return sendHttpError(
          reply,
          404,
          'ARTIFACT_SHARE_NOT_FOUND',
          'Share link not found',
        );
      }

      const initialSnapshot: ArtifactStateDto = {
        artifactId: share.artifactId,
        version: share.snapshotVersion,
        state: parseSnapshotState(share.snapshotStateJson),
        updatedBy: null,
        updatedAt: share.createdAt,
      };
      const { srcdoc } = buildSandboxedHtmlSrcdoc(share.snapshotContent, {
        artifactId: share.artifactId,
        mode: 'readonly',
        initialSnapshot,
      });

      reply.header('Content-Type', 'text/html; charset=utf-8');
      reply.header('Content-Security-Policy', ARTIFACT_SHARE_OUTER_CSP);
      return reply.code(200).send(buildSharedArtifactShellHtml(srcdoc));
    },
  );
}
