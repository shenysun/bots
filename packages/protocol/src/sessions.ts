import { z } from 'zod';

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

export interface SessionsWsMethodMap {
  'sessions.archive': {
    params: SessionsArchiveParams;
    result: SessionsArchiveResult;
  };
}
