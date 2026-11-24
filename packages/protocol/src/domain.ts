import { z } from 'zod';

export const UserDtoSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  displayName: z.string().min(1).max(100),
  createdAt: z.string(),
});

export type UserDto = z.infer<typeof UserDtoSchema>;

export const BotDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().min(1).max(100),
  description: z.string().max(500),
  avatar: z.string().min(1).max(64),
  systemPrompt: z.string(),
  isDefault: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type BotDto = z.infer<typeof BotDtoSchema>;

export const ThreadDtoSchema = z.object({
  id: z.string().min(1),
  botId: z.string().min(1),
  userId: z.string().min(1),
  title: z.string().min(1).max(200),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type ThreadDto = z.infer<typeof ThreadDtoSchema>;
