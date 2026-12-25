import { z } from 'zod';

export const MemoryScopeSchema = z.enum(['user', 'bot']);
export type MemoryScope = z.infer<typeof MemoryScopeSchema>;

export const MemoryDtoSchema = z.object({
  id: z.string().min(1),
  scope: MemoryScopeSchema,
  botId: z.string().min(1).nullable(),
  content: z.string().min(1),
  categories: z.array(z.string().min(1)).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type MemoryDto = z.infer<typeof MemoryDtoSchema>;

export const MemoriesListParamsSchema = z.object({
  scope: MemoryScopeSchema.optional(),
  botId: z.string().min(1).optional(),
});

export const MemoriesListResultSchema = z.object({
  memories: z.array(MemoryDtoSchema),
});

export const MemoriesDeleteParamsSchema = z.object({
  memoryId: z.string().min(1).max(128),
  scope: MemoryScopeSchema,
  botId: z.string().min(1).optional(),
});

export const MemoriesDeleteResultSchema = z.object({
  deleted: z.literal(true),
  memoryId: z.string().min(1),
});

export const MemoriesUpdateParamsSchema = z.object({
  memoryId: z.string().min(1).max(128),
  scope: MemoryScopeSchema,
  botId: z.string().min(1).optional(),
  content: z.string().trim().min(1).max(2_000),
});

export type MemoriesUpdateParams = z.infer<typeof MemoriesUpdateParamsSchema>;

export const MemoriesUpdateResultSchema = z.object({
  memory: MemoryDtoSchema,
});

export const MemoriesUpdatedPayloadSchema = z.object({
  scope: MemoryScopeSchema,
  botId: z.string().min(1).nullable(),
  memories: z.array(MemoryDtoSchema),
});

export type MemoriesUpdatedPayload = z.infer<
  typeof MemoriesUpdatedPayloadSchema
>;
