import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const SHARE_TOKEN_PREFIX = 'shr_';
const SHARE_TOKEN_BYTES = 24;
const PREVIEW_LENGTH = 12;

export interface GeneratedArtifactShareToken {
  readonly token: string;
  readonly tokenHash: string;
  readonly tokenPrefix: string;
}

export function hashArtifactShareToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateArtifactShareToken(): GeneratedArtifactShareToken {
  const raw = randomBytes(SHARE_TOKEN_BYTES).toString('base64url');
  const token = `${SHARE_TOKEN_PREFIX}${raw}`;
  return {
    token,
    tokenHash: hashArtifactShareToken(token),
    tokenPrefix: token.slice(0, PREVIEW_LENGTH),
  };
}

export function verifyArtifactShareToken(
  providedToken: string,
  storedHash: string,
): boolean {
  if (!providedToken || !storedHash) {
    return false;
  }
  const providedHash = hashArtifactShareToken(providedToken);
  const a = Buffer.from(providedHash, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export interface ArtifactShareUrlOptions {
  readonly publicBaseUrl?: string;
  readonly fallbackPort?: number;
}

export function buildArtifactShareUrl(
  token: string,
  options: ArtifactShareUrlOptions = {},
): string {
  const base = (
    options.publicBaseUrl?.trim() ||
    `http://127.0.0.1:${options.fallbackPort ?? 3001}`
  ).replace(/\/+$/, '');
  return `${base}/api/shared/artifacts/${encodeURIComponent(token)}`;
}
