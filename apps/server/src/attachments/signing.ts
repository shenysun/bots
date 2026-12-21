import { createHmac, timingSafeEqual } from 'node:crypto';

const TOKEN_PURPOSE = 'bots-attachment-download-v1';

function computeSignature(
  attachmentId: string,
  expiresAtMs: number,
  secret: string,
): Buffer {
  return createHmac('sha256', secret)
    .update(`${TOKEN_PURPOSE}:${attachmentId}:${expiresAtMs}`)
    .digest();
}

export function signAttachmentToken(input: {
  attachmentId: string;
  expiresAtMs: number;
  secret: string;
}): string {
  const sig = computeSignature(
    input.attachmentId,
    input.expiresAtMs,
    input.secret,
  ).toString('base64url');
  return `${input.expiresAtMs}.${sig}`;
}

export function verifyAttachmentToken(input: {
  token: string;
  attachmentId: string;
  secret: string;
  nowMs?: number;
}): boolean {
  const dotIdx = input.token.indexOf('.');
  if (dotIdx <= 0 || dotIdx === input.token.length - 1) {
    return false;
  }
  const rawExp = input.token.slice(0, dotIdx);
  const rawSig = input.token.slice(dotIdx + 1);
  if (!/^\d+$/.test(rawExp)) {
    return false;
  }
  const expiresAtMs = Number(rawExp);
  if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= 0) {
    return false;
  }
  const now = input.nowMs ?? Date.now();
  if (now >= expiresAtMs) {
    return false;
  }

  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(rawSig, 'base64url');
  } catch {
    return false;
  }
  const expectedSig = computeSignature(
    input.attachmentId,
    expiresAtMs,
    input.secret,
  );
  if (providedSig.length !== expectedSig.length) {
    return false;
  }
  return timingSafeEqual(providedSig, expectedSig);
}

export function buildLocalSignedUrl(
  publicBaseUrl: string,
  attachmentId: string,
  token: string,
): string {
  const base = publicBaseUrl.replace(/\/+$/, '');
  return `${base}/api/attachments/${encodeURIComponent(attachmentId)}?token=${encodeURIComponent(token)}`;
}

export function createLocalSignedDownloadUrl(input: {
  publicBaseUrl: string;
  signingSecret: string;
  attachmentId: string;
  expiresInSec: number;
  nowMs: number;
}): string {
  const token = signAttachmentToken({
    attachmentId: input.attachmentId,
    expiresAtMs: input.nowMs + input.expiresInSec * 1000,
    secret: input.signingSecret,
  });
  return buildLocalSignedUrl(input.publicBaseUrl, input.attachmentId, token);
}

export function buildContentDisposition(
  filename: string,
  dispositionType: 'inline' | 'attachment',
): string {
  const asciiFallback = filename
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;]/g, '_')
    .trim() || 'attachment';
  const encodedUtf8 = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${dispositionType}; filename="${asciiFallback}"; filename*=UTF-8''${encodedUtf8}`;
}
