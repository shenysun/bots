import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const WEBHOOK_TOKEN_PREFIX = 'rtk_';
const WEBHOOK_TOKEN_BYTES = 24;
const PREVIEW_LENGTH = 12;

export interface GeneratedWebhookToken {
  readonly token: string;
  readonly tokenHash: string;
  readonly tokenPrefix: string;
}

export function hashWebhookToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function generateWebhookToken(): GeneratedWebhookToken {
  const raw = randomBytes(WEBHOOK_TOKEN_BYTES).toString('base64url');
  const token = `${WEBHOOK_TOKEN_PREFIX}${raw}`;
  return {
    token,
    tokenHash: hashWebhookToken(token),
    tokenPrefix: token.slice(0, PREVIEW_LENGTH),
  };
}

export function verifyWebhookToken(
  providedToken: string,
  storedHash: string,
): boolean {
  if (!providedToken || !storedHash) {
    return false;
  }
  const providedHash = hashWebhookToken(providedToken);
  const a = Buffer.from(providedHash, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export interface WebhookUrlOptions {
  readonly publicBaseUrl?: string;
  readonly fallbackPort?: number;
}

export function buildWebhookUrl(
  routineId: string,
  options: WebhookUrlOptions = {},
): string {
  const base = (
    options.publicBaseUrl?.trim() ||
    `http://127.0.0.1:${options.fallbackPort ?? 3001}`
  ).replace(/\/+$/, '');
  return `${base}/api/webhooks/routines/${encodeURIComponent(routineId)}`;
}
