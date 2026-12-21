import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { PassThrough, Readable, Transform } from 'node:stream';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AttachmentKind } from '@bots/protocol';
import {
  buildContentDisposition,
  verifyAttachmentToken,
} from '../attachments/signing.js';
import type { AttachmentStorage } from '../attachments/types.js';
import type { ServerEnv } from '../config/env.js';
import {
  toAttachmentDto,
  type BotsRepository,
} from '../repositories/types.js';
import { resolveSession, sendHttpError } from './auth.js';

const SAFE_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

class AttachmentSizeLimitError extends Error {
  constructor(
    readonly kind: AttachmentKind,
    readonly maxBytes: number,
  ) {
    super(
      kind === 'image'
        ? `Image exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MiB`
        : `File exceeds maximum size of ${Math.round(maxBytes / (1024 * 1024))} MiB`,
    );
    this.name = 'AttachmentSizeLimitError';
  }
}

export function sanitizeFilename(raw: string | undefined): string {
  const base = (raw ?? '')
    .split(/[\\/]/)
    .pop()
    ?.replace(/[\x00-\x1f\x7f"<>|:*?]/g, '')
    .trim();
  if (!base || base === '.' || base === '..') {
    return 'attachment';
  }
  return base.slice(0, 255);
}

function normalizeMimeType(raw: string | undefined): string {
  const normalized = (raw ?? '')
    .split(';')[0]
    ?.trim()
    .toLowerCase();
  return normalized || 'application/octet-stream';
}

function sniffRasterImageMime(head: Buffer): string | null {
  if (
    head.length >= 8 &&
    head[0] === 0x89 &&
    head[1] === 0x50 &&
    head[2] === 0x4e &&
    head[3] === 0x47
  ) {
    return 'image/png';
  }
  if (
    head.length >= 3 &&
    head[0] === 0xff &&
    head[1] === 0xd8 &&
    head[2] === 0xff
  ) {
    return 'image/jpeg';
  }
  if (
    head.length >= 6 &&
    head.subarray(0, 6).toString('ascii').startsWith('GIF8')
  ) {
    return 'image/gif';
  }
  if (
    head.length >= 12 &&
    head.subarray(0, 4).toString('ascii') === 'RIFF' &&
    head.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  return null;
}

function classifyUpload(
  rawMimeType: string | undefined,
  headBytes: Buffer,
): { mimeType: string; kind: AttachmentKind } {
  const declared = normalizeMimeType(rawMimeType);
  const effectiveMime =
    declared === 'application/octet-stream'
      ? (sniffRasterImageMime(headBytes) ?? declared)
      : declared;
  const kind: AttachmentKind = SAFE_INLINE_IMAGE_MIMES.has(effectiveMime)
    ? 'image'
    : 'file';
  return { mimeType: effectiveMime, kind };
}

function buildStorageKey(
  userId: string,
  attachmentId: string,
  filename: string,
): string {
  const rawExt = extname(filename).toLowerCase().replace(/[^a-z0-9.]/g, '');
  const safeExt = rawExt.length <= 16 ? rawExt : '';
  return `${userId}/${attachmentId}${safeExt}`;
}

async function peekFirstChunk(
  source: Readable,
): Promise<{ head: Buffer; stream: Readable }> {
  const iterator = source[Symbol.asyncIterator]();
  const first = await iterator.next();
  if (first.done) {
    return { head: Buffer.alloc(0), stream: Readable.from([]) };
  }
  const head = Buffer.isBuffer(first.value)
    ? first.value
    : Buffer.from(first.value as Uint8Array);
  const rest = Readable.from(
    (async function* () {
      yield head;
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        yield next.value;
      }
    })(),
  );
  return { head, stream: rest };
}

function createSizeLimitStream(
  source: Readable,
  kind: AttachmentKind,
  maxBytes: number,
  multipartFile: Readable & { truncated?: boolean },
): Readable {
  let received = 0;
  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      const len = Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(chunk);
      received += len;
      if (received > maxBytes) {
        source.destroy();
        callback(new AttachmentSizeLimitError(kind, maxBytes));
        return;
      }
      callback(null, chunk);
    },
    flush(callback) {
      if (multipartFile.truncated) {
        callback(new AttachmentSizeLimitError(kind, maxBytes));
        return;
      }
      callback();
    },
  });

  const out = new PassThrough();
  source.on('error', (err) => out.destroy(err));
  limiter.on('error', (err) => out.destroy(err));
  source.pipe(limiter).pipe(out);
  return out;
}

function applyDownloadSecurityHeaders(
  reply: FastifyReply,
  options: {
    filename: string;
    mimeType: string;
    isSafeInline: boolean;
    cacheControl: string;
  },
): void {
  reply.header('x-content-type-options', 'nosniff');
  reply.header('cache-control', options.cacheControl);
  reply.header(
    'content-disposition',
    buildContentDisposition(
      options.filename,
      options.isSafeInline ? 'inline' : 'attachment',
    ),
  );
}

export function registerAttachmentRoutes(
  app: FastifyInstance,
  deps: {
    env: ServerEnv;
    repository: BotsRepository;
    attachmentStorage: AttachmentStorage;
    nowMs?: () => number;
  },
): void {
  const { env, repository, attachmentStorage } = deps;
  const nowMs = deps.nowMs ?? (() => Date.now());

  app.post('/api/attachments', async (request, reply) => {
    const resolved = await resolveSession(
      request,
      repository,
      env.SESSION_SECRET,
    );
    if (!resolved) {
      return sendHttpError(reply, 401, 'UNAUTHORIZED', 'Authentication required');
    }

    let part;
    try {
      part = await request.file();
    } catch (err) {
      const statusCode =
        typeof err === 'object' &&
        err !== null &&
        'statusCode' in err &&
        typeof (err as { statusCode?: unknown }).statusCode === 'number'
          ? (err as { statusCode: number }).statusCode
          : 400;
      if (statusCode === 413) {
        return sendHttpError(
          reply,
          413,
          'PAYLOAD_TOO_LARGE',
          'Attachment exceeds maximum allowed size',
        );
      }
      return sendHttpError(
        reply,
        400,
        'BAD_REQUEST',
        'Invalid multipart/form-data upload',
      );
    }

    if (!part) {
      return sendHttpError(
        reply,
        400,
        'VALIDATION_ERROR',
        'Missing file field in multipart upload',
      );
    }

    const filename = sanitizeFilename(part.filename);
    const { head, stream: replayedStream } = await peekFirstChunk(part.file);
    const { mimeType, kind } = classifyUpload(part.mimetype, head);
    const maxBytes =
      kind === 'image'
        ? env.ATTACHMENT_MAX_IMAGE_BYTES
        : env.ATTACHMENT_MAX_FILE_BYTES;

    const attachmentId = randomUUID();
    const storageKey = buildStorageKey(resolved.user.id, attachmentId, filename);
    const limitedStream = createSizeLimitStream(
      replayedStream,
      kind,
      maxBytes,
      part.file,
    );

    let sizeBytes: number;
    try {
      const result = await attachmentStorage.putObject({
        key: storageKey,
        body: limitedStream,
        contentType: mimeType,
      });
      sizeBytes = result.sizeBytes;
    } catch (err) {
      await attachmentStorage.deleteObject(storageKey).catch(() => undefined);
      if (err instanceof AttachmentSizeLimitError) {
        return sendHttpError(reply, 413, 'PAYLOAD_TOO_LARGE', err.message, {
          kind: err.kind,
          maxBytes: err.maxBytes,
        });
      }
      throw err;
    }

    try {
      const record = await repository.createAttachment({
        id: attachmentId,
        userId: resolved.user.id,
        filename,
        mimeType,
        kind,
        sizeBytes,
        storageDriver: attachmentStorage.driver,
        storageKey,
        createdAt: new Date(nowMs()),
      });
      return reply.code(201).send(toAttachmentDto(record));
    } catch (err) {
      await attachmentStorage.deleteObject(storageKey).catch(() => undefined);
      throw err;
    }
  });

  app.get<{ Params: { id: string }; Querystring: { token?: string } }>(
    '/api/attachments/:id',
    async (request, reply) => {
      const attachmentId = request.params.id;
      const signedToken = request.query?.token;

      let authenticatedUserId: string | null = null;
      if (typeof signedToken === 'string' && signedToken.length > 0) {
        const valid = verifyAttachmentToken({
          token: signedToken,
          attachmentId,
          secret: env.SESSION_SECRET,
          nowMs: nowMs(),
        });
        if (!valid) {
          return sendHttpError(
            reply,
            401,
            'UNAUTHORIZED',
            'Invalid or expired attachment token',
          );
        }
      } else {
        const resolved = await resolveSession(
          request,
          repository,
          env.SESSION_SECRET,
        );
        if (!resolved) {
          return sendHttpError(
            reply,
            401,
            'UNAUTHORIZED',
            'Authentication required',
          );
        }
        authenticatedUserId = resolved.user.id;
      }

      const record = await repository.findAttachmentById(attachmentId);
      if (!record) {
        return sendHttpError(reply, 404, 'NOT_FOUND', 'Attachment not found');
      }
      if (authenticatedUserId !== null && record.userId !== authenticatedUserId) {
        return sendHttpError(
          reply,
          403,
          'FORBIDDEN',
          'You do not have access to this attachment',
        );
      }

      const isSafeInline =
        record.kind === 'image' && SAFE_INLINE_IMAGE_MIMES.has(record.mimeType);
      const cacheControl = signedToken
        ? 'private, no-store'
        : 'private, max-age=3600';

      applyDownloadSecurityHeaders(reply, {
        filename: record.filename,
        mimeType: record.mimeType,
        isSafeInline,
        cacheControl,
      });

      if (attachmentStorage.driver === 's3') {
        const signedUrl = await attachmentStorage.getSignedUrl({
          attachmentId: record.id,
          key: record.storageKey,
          expiresInSec: env.ATTACHMENT_SIGNED_URL_TTL_SEC,
          filename: record.filename,
          mimeType: record.mimeType,
          forceDownload: !isSafeInline,
        });
        return reply.redirect(signedUrl, 302);
      }

      const stored = await attachmentStorage.getObject(record.storageKey);
      if (!stored) {
        return sendHttpError(
          reply,
          404,
          'NOT_FOUND',
          'Attachment binary not found',
        );
      }

      reply.header('content-type', record.mimeType);
      if (stored.contentLength !== undefined) {
        reply.header('content-length', String(stored.contentLength));
      }
      return reply.code(200).send(stored.stream);
    },
  );
}
