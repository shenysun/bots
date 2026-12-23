import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify';
import type { BotsRepository } from '../repositories/types.js';
import type { RoutineDispatcher } from '../routines/routine-dispatcher.js';
import type { RoutineScheduler } from '../routines/routine-scheduler.js';
import { verifyWebhookToken } from '../routines/webhook-token.js';
import { sendHttpError } from './auth.js';

export const WEBHOOK_MAX_INGRESS_BYTES = 64 * 1024;
export const WEBHOOK_MAX_PROMPT_BODY_BYTES = 16 * 1024;

export interface RoutineWebhookRouteDeps {
  readonly repository: BotsRepository;
  readonly routineDispatcher: RoutineDispatcher;
  readonly routineScheduler: RoutineScheduler;
}

export interface TruncatedWebhookPayload {
  readonly text: string;
  readonly truncated: boolean;
  readonly originalBytes: number;
  readonly keptBytes: number;
}

function utf8SequenceLength(leadByte: number): number {
  if ((leadByte & 0x80) === 0x00) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 1;
}

/**
 * Truncates raw UTF-8 bytes to at most `maxBytes` without splitting a
 * multi-byte UTF-8 character across the boundary.
 */
export function truncateWebhookPayloadUtf8(
  rawBody: Buffer,
  maxBytes = WEBHOOK_MAX_PROMPT_BODY_BYTES,
): TruncatedWebhookPayload {
  const originalBytes = rawBody.byteLength;
  if (originalBytes === 0) {
    return { text: '', truncated: false, originalBytes: 0, keptBytes: 0 };
  }
  if (originalBytes <= maxBytes) {
    return {
      text: rawBody.toString('utf8'),
      truncated: false,
      originalBytes,
      keptBytes: originalBytes,
    };
  }

  let end = maxBytes;
  if (end > 0) {
    // Walk back at most 4 bytes to find the leading byte of the final sequence.
    let lead = end - 1;
    while (lead > 0 && end - lead < 4 && (rawBody[lead]! & 0xc0) === 0x80) {
      lead -= 1;
    }
    const leadByte = rawBody[lead]!;
    if ((leadByte & 0xc0) !== 0x80) {
      const seqLen = utf8SequenceLength(leadByte);
      if (lead + seqLen > end) {
        end = lead;
      }
    }
  }

  return {
    text: rawBody.subarray(0, end).toString('utf8'),
    truncated: true,
    originalBytes,
    keptBytes: end,
  };
}

export function buildWebhookTriggerPrompt(
  basePrompt: string,
  rawBody: Buffer,
  contentType?: string,
): string {
  const payload = truncateWebhookPayloadUtf8(rawBody);
  if (payload.originalBytes === 0) {
    return basePrompt;
  }
  const cleanContentType = contentType
    ?.replace(/[\x00-\x1f\x7f]/g, ' ')
    .trim();
  const header = cleanContentType
    ? `[Webhook Payload (${cleanContentType})]`
    : '[Webhook Payload]';
  const marker = payload.truncated
    ? `\n[... webhook payload truncated to ${payload.keptBytes} bytes (16 KB limit) from ${payload.originalBytes} bytes ...]`
    : '';
  return `${basePrompt}\n\n${header}\n${payload.text}${marker}`;
}

function extractWebhookToken(request: FastifyRequest): string | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string' && /^Bearer(?:\s|$)/i.test(authHeader.trim())) {
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    return match?.[1] ?? null;
  }
  const query = request.query as Record<string, unknown> | undefined;
  const queryToken = query?.token;
  if (typeof queryToken === 'string' && queryToken.trim().length > 0) {
    return queryToken.trim();
  }
  return null;
}

export async function registerRoutineWebhookRoutes(
  app: FastifyInstance,
  deps: RoutineWebhookRouteDeps,
): Promise<void> {
  await app.register(async (scope) => {
    scope.removeAllContentTypeParsers();
    scope.addContentTypeParser(
      '*',
      { parseAs: 'buffer', bodyLimit: WEBHOOK_MAX_INGRESS_BYTES },
      (_req, body, done) => {
        done(null, body);
      },
    );

    scope.setErrorHandler((error: FastifyError, _req, reply) => {
      if (
        error.statusCode === 413 ||
        error.code === 'FST_ERR_CTP_BODY_TOO_LARGE'
      ) {
        return sendHttpError(
          reply,
          413,
          'PAYLOAD_TOO_LARGE',
          'Webhook payload exceeds the 64 KB limit',
        );
      }
      throw error;
    });

    scope.post<{ Params: { routineId: string } }>(
      '/api/webhooks/routines/:routineId',
      { bodyLimit: WEBHOOK_MAX_INGRESS_BYTES },
      async (request, reply) => {
        const rawBody = Buffer.isBuffer(request.body)
          ? request.body
          : Buffer.alloc(0);
        if (rawBody.byteLength > WEBHOOK_MAX_INGRESS_BYTES) {
          return sendHttpError(
            reply,
            413,
            'PAYLOAD_TOO_LARGE',
            'Webhook payload exceeds the 64 KB limit',
          );
        }

        const routineId = request.params.routineId?.trim();
        const providedToken = extractWebhookToken(request);
        if (!routineId || !providedToken) {
          return sendHttpError(
            reply,
            401,
            'UNAUTHORIZED',
            'Invalid webhook credentials',
          );
        }

        const record = await deps.repository.findRoutineById(routineId);
        if (
          !record ||
          !record.enabled ||
          record.trigger.kind !== 'webhook' ||
          !record.webhookTokenHash ||
          !verifyWebhookToken(providedToken, record.webhookTokenHash)
        ) {
          return sendHttpError(
            reply,
            401,
            'UNAUTHORIZED',
            'Invalid webhook credentials',
          );
        }

        const quota =
          await deps.routineDispatcher.consumeAutomaticQuotaOrRecordLimited(
            record,
            'webhook',
          );
        if (!quota.allowed) {
          return sendHttpError(
            reply,
            429,
            'RATE_LIMITED',
            'Hourly automatic routine run limit exceeded',
          );
        }

        const contentType =
          typeof request.headers['content-type'] === 'string'
            ? request.headers['content-type']
            : undefined;
        const promptOverride = buildWebhookTriggerPrompt(
          record.prompt,
          rawBody,
          contentType,
        );

        void deps.routineScheduler.enqueueDispatch(record, {
          triggerKind: 'webhook',
          promptOverride,
          routineRunId: quota.routineRunId,
        });

        return reply.code(202).send({
          accepted: true as const,
          routineId: record.id,
        });
      },
    );
  });
}
