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

export const AuthSessionResponseSchema = z.object({
  user: UserDtoSchema,
});

export type AuthSessionResponse = z.infer<typeof AuthSessionResponseSchema>;

export const WsTicketResponseSchema = z.object({
  ticket: z.string().min(1),
  expiresAt: z.string(),
});

export type WsTicketResponse = z.infer<typeof WsTicketResponseSchema>;

export const HealthResponseSchema = z.object({
  ok: z.literal(true),
  service: z.string(),
  devLoginEnabled: z.boolean(),
});

export type HealthResponse = z.infer<typeof HealthResponseSchema>;

export const HttpErrorResponseSchema = z.object({
  error: ProtocolErrorSchema,
});

export type HttpErrorResponse = z.infer<typeof HttpErrorResponseSchema>;
