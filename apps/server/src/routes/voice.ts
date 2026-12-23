import type { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { VoiceTranscribeResultSchema } from '@bots/protocol';
import type { ServerEnv } from '../config/env.js';
import type { BotsRepository } from '../repositories/types.js';
import { SttUpstreamError, type SttProvider } from '../voice/stt-provider.js';
import { resolveSession, sendHttpError } from './auth.js';
import { sanitizeFilename } from './attachments.js';

const ALLOWED_AUDIO_MIMES = new Set([
  'audio/webm',
  'audio/ogg',
  'audio/mp4',
  'audio/mpeg',
  'audio/wav',
  'audio/x-m4a',
  'audio/flac',
]);

const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_REQUESTS = 20;

class AudioTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super(`Audio exceeds maximum allowed size (${maxBytes} bytes)`);
    this.name = 'AudioTooLargeError';
  }
}

function normalizeMimeType(raw: string | undefined): string {
  return (raw ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

async function readStreamWithLimit(
  stream: Readable & { truncated?: boolean },
  maxBytes: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new AudioTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }
  if (stream.truncated) {
    throw new AudioTooLargeError(maxBytes);
  }
  return Buffer.concat(chunks, total);
}

export function registerVoiceRoutes(
  app: FastifyInstance,
  deps: {
    env: ServerEnv;
    repository: BotsRepository;
    sttProvider?: SttProvider;
    nowMs?: () => number;
  },
): void {
  const { env, repository, sttProvider } = deps;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const maxAudioBytes = env.VOICE_STT_MAX_AUDIO_BYTES;

  const inFlightUsers = new Set<string>();
  const requestTimestamps = new Map<string, number[]>();

  function pruneAndCheckRateLimit(userId: string, now: number): boolean {
    if (inFlightUsers.has(userId)) {
      return false;
    }
    const cutoff = now - RATE_LIMIT_WINDOW_MS;
    const existing = requestTimestamps.get(userId);
    const recent = existing ? existing.filter((ts) => ts > cutoff) : [];
    if (recent.length >= RATE_LIMIT_MAX_REQUESTS) {
      requestTimestamps.set(userId, recent);
      return false;
    }
    recent.push(now);
    requestTimestamps.set(userId, recent);
    return true;
  }

  app.post('/api/voice/transcribe', async (request, reply) => {
    const resolved = await resolveSession(request, repository, env.SESSION_SECRET);
    if (!resolved) {
      return sendHttpError(reply, 401, 'UNAUTHORIZED', 'Authentication required');
    }

    if (!sttProvider) {
      return sendHttpError(
        reply,
        503,
        'SERVICE_UNAVAILABLE',
        'Voice transcription is not configured',
      );
    }

    const userId = resolved.user.id;
    if (!pruneAndCheckRateLimit(userId, nowMs())) {
      return sendHttpError(
        reply,
        429,
        'RATE_LIMITED',
        'Too many voice transcription requests',
      );
    }

    inFlightUsers.add(userId);
    const abortController = new AbortController();
    const onClientClose = () => {
      if (!reply.raw.writableEnded) {
        abortController.abort(new DOMException('Client disconnected', 'AbortError'));
      }
    };
    request.raw.once('close', onClientClose);

    try {
      let part;
      try {
        part = await request.file({
          limits: { files: 1, fileSize: maxAudioBytes },
        });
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
            `Audio exceeds maximum allowed size (${maxAudioBytes} bytes)`,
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
          'Missing audio file field in multipart upload',
        );
      }

      const mimeType = normalizeMimeType(part.mimetype);
      if (!ALLOWED_AUDIO_MIMES.has(mimeType)) {
        part.file.resume();
        return sendHttpError(
          reply,
          400,
          'VALIDATION_ERROR',
          `Unsupported audio MIME type: ${mimeType || 'unknown'}`,
        );
      }

      let audio: Buffer;
      try {
        audio = await readStreamWithLimit(part.file, maxAudioBytes);
      } catch (err) {
        if (err instanceof AudioTooLargeError) {
          return sendHttpError(reply, 413, 'PAYLOAD_TOO_LARGE', err.message, {
            maxBytes: err.maxBytes,
          });
        }
        throw err;
      }

      if (audio.length === 0) {
        return sendHttpError(
          reply,
          400,
          'VALIDATION_ERROR',
          'Audio file must not be empty',
        );
      }

      const result = await sttProvider.transcribe({
        audio,
        mimeType,
        filename: sanitizeFilename(part.filename),
        signal: abortController.signal,
      });

      return reply.code(200).send(VoiceTranscribeResultSchema.parse(result));
    } catch (err) {
      if (abortController.signal.aborted) {
        return;
      }
      if (err instanceof SttUpstreamError) {
        if (err.code === 'TIMEOUT') {
          return sendHttpError(reply, 504, 'REQUEST_TIMEOUT', err.message);
        }
        return sendHttpError(reply, 502, 'SERVICE_UNAVAILABLE', err.message);
      }
      throw err;
    } finally {
      request.raw.off('close', onClientClose);
      inFlightUsers.delete(userId);
    }
  });
}
