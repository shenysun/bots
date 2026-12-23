import { z } from 'zod';

export const VoiceTranscribeResultSchema = z.object({
  text: z.string(),
  language: z.string().min(1).optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

export type VoiceTranscribeResult = z.infer<typeof VoiceTranscribeResultSchema>;
