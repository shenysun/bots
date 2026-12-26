import { z } from 'zod';
import { ChatMessageRoleSchema } from './domain.js';

export const SessionKindSchema = z.enum(['bot', 'group']);
export type SessionKind = z.infer<typeof SessionKindSchema>;

export const SessionsArchiveParamsSchema = z.object({
  sessionId: z.string().trim().min(1),
  archived: z.boolean(),
});

export type SessionsArchiveParams = z.infer<typeof SessionsArchiveParamsSchema>;

export const SessionsArchiveResultSchema = z.object({
  sessionId: z.string().min(1),
  kind: SessionKindSchema,
  archivedAt: z.string().nullable(),
});

export type SessionsArchiveResult = z.infer<typeof SessionsArchiveResultSchema>;

export const SessionSearchHitDtoSchema = z.object({
  sessionId: z.string().min(1),
  kind: SessionKindSchema,
  title: z.string(),
  archived: z.boolean(),
  messageId: z.string().min(1),
  role: ChatMessageRoleSchema,
  senderBotId: z.string().min(1).optional(),
  snippet: z.string(),
  matchedAt: z.string(),
});

export type SessionSearchHitDto = z.infer<typeof SessionSearchHitDtoSchema>;

export const SessionsSearchParamsSchema = z.object({
  query: z.string().trim().min(1).max(200),
});

export type SessionsSearchParams = z.infer<typeof SessionsSearchParamsSchema>;

export const SessionsSearchResultSchema = z.object({
  query: z.string(),
  results: z.array(SessionSearchHitDtoSchema),
  truncated: z.boolean(),
});

export type SessionsSearchResult = z.infer<typeof SessionsSearchResultSchema>;

export interface SessionsWsMethodMap {
  'sessions.archive': {
    params: SessionsArchiveParams;
    result: SessionsArchiveResult;
  };
  'sessions.search': {
    params: SessionsSearchParams;
    result: SessionsSearchResult;
  };
}
