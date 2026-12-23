import { z } from 'zod';
import { UserDtoSchema } from './domain.js';
import { ProtocolErrorSchema } from './errors.js';

export const RegisterRequestSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(8).max(128),
  displayName: z.string().trim().min(1).max(100).optional(),
});

export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z.object({
  email: z.string().trim().email().max(255),
  password: z.string().min(1).max(128),
});

export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const TicketPurposeSchema = z.enum([
  'client',
  'machine',
  'browser_live',
]);

export type TicketPurpose = z.infer<typeof TicketPurposeSchema>;

export const AuthSessionResponseSchema = z.object({
  user: UserDtoSchema,
  sessionToken: z.string().min(1).optional(),
});

export type AuthSessionResponse = z.infer<typeof AuthSessionResponseSchema>;

export const WsTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.string(),
  purpose: TicketPurposeSchema.optional(),
});

export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;

export const HealthStorageModeSchema = z.enum(['memory', 'mysql']);

export type HealthStorageMode = z.infer<typeof HealthStorageModeSchema>;

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  service: z.string(),
  devLoginEnabled: z.boolean(),
  storageMode: HealthStorageModeSchema.optional(),
  buildCommit: z.string().min(1).optional(),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const HttpErrorResponseSchema = z.object({
  error: ProtocolErrorSchema,
});

export type HttpErrorResponse = z.infer<typeof HttpErrorResponseSchema>;
