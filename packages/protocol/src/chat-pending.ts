import { z } from 'zod';
import { AttachmentDtoSchema } from './domain.js';
import { TurnOverridesSchema } from './chat-overrides.js';
import { ProtocolErrorSchema } from './errors.js';

/** A single follow-up message queued in memory while a Session run is active. */
export const PendingChatMessageSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  content: z.string(),
  attachments: z.array(AttachmentDtoSchema).optional(),
  mentionBotIds: z.array(z.string().min(1)).optional(),
  mentionAll: z.boolean().optional(),
  clientMessageId: z.string().min(1).optional(),
  turnOverrides: TurnOverridesSchema.optional(),
  createdAt: z.string(),
});

export type PendingChatMessage = z.infer<typeof PendingChatMessageSchema>;

export const ChatPendingUpdatedPayloadSchema = z.object({
  sessionId: z.string().min(1),
  pendingMessage: PendingChatMessageSchema.nullable(),
  error: ProtocolErrorSchema.optional(),
});

export type ChatPendingUpdatedPayload = z.infer<
  typeof ChatPendingUpdatedPayloadSchema
>;

export const ChatPendingInterruptParamsSchema = z.object({
  sessionId: z.string().min(1),
});

export const ChatPendingInterruptResultSchema = z.object({
  sessionId: z.string().min(1),
  interruptedRunId: z.string().nullable(),
  dispatchedRunId: z.string().nullable(),
});
