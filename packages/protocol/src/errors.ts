import { z } from 'zod';

export const ErrorCodeSchema = z.enum([
  'UNAUTHORIZED',
  'INVALID_CREDENTIALS',
  'EMAIL_ALREADY_EXISTS',
  'SESSION_REVOKED',
  'INVALID_WS_TICKET',
  'WS_TICKET_EXPIRED',
  'FORBIDDEN',
  'NOT_FOUND',
  'VALIDATION_ERROR',
  'BAD_REQUEST',
  'PAYLOAD_TOO_LARGE',
  'CONFLICT',
  'SESSION_BUSY',
  'RATE_LIMITED',
  'SERVICE_UNAVAILABLE',
  'LISTING_LIMIT_EXCEEDED',
  'INTERNAL_ERROR',
  'NOT_CONNECTED',
  'REQUEST_TIMEOUT',
  'ARTIFACT_NOT_FOUND',
  'ARTIFACT_VERSION_NOT_FOUND',
  'ARTIFACT_CONTENT_TOO_LARGE',
  'ARTIFACT_INVALID_KIND',
  'ARTIFACT_STATE_TOO_LARGE',
  'ARTIFACT_STATE_INVALID',
  'ARTIFACT_STATE_CONFLICT',
  'ARTIFACT_SHARE_NOT_FOUND',
  'ARTIFACT_SHARE_UNSUPPORTED_KIND',
  'OAUTH_CLIENT_NOT_CONFIGURED',
  'DCR_UNSUPPORTED',
]);

export type ErrorCode = z.infer<typeof ErrorCodeSchema>;

export const ProtocolErrorSchema = z.object({
  code: ErrorCodeSchema,
  message: z.string(),
  details: z.unknown().optional(),
});

export type ProtocolError = z.infer<typeof ProtocolErrorSchema>;
