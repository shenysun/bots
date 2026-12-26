import { z } from 'zod';
import { TurnOverridesSchema } from './chat-overrides.js';
import { PendingChatMessageSchema } from './chat-pending.js';

/**
 * `clientMessageId` makes a send idempotent: resending the same id on the
 * same Session returns the original run instead of starting (or rejecting)
 * another.
 */
export const ChatSendParamsSchema = z
  .object({
    sessionId: z.string().min(1),
    content: z.string().trim().max(32_000),
    attachmentIds: z.array(z.string().trim().min(1)).max(100).optional(),
    clientMessageId: z.string().trim().min(1).max(128).optional(),
    mentionBotIds: z.array(z.string().trim().min(1)).max(20).optional(),
    mentionAll: z.boolean().optional(),
    clientTimezone: z.string().trim().min(1).max(100).optional(),
    turnOverrides: TurnOverridesSchema.optional(),
  })
  .refine(
    (val) =>
      val.content.length > 0 ||
      (val.attachmentIds !== undefined && val.attachmentIds.length > 0),
    {
      message: 'Either content or at least one attachment is required',
      path: ['content'],
    },
  );

export type ChatSendParams = z.infer<typeof ChatSendParamsSchema>;

export const ChatSendResultSchema = z.object({
  runId: z.string().min(1).nullable(),
  sessionId: z.string().min(1),
  deduplicated: z.boolean().optional(),
  queued: z.boolean().optional(),
  pendingMessage: PendingChatMessageSchema.optional(),
});

export type ChatSendResult = z.infer<typeof ChatSendResultSchema>;
