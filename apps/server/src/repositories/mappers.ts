import {
  TargetPreferenceSchema,
  type BotDto,
  type TargetPreference,
  type ThreadDto,
} from '@bots/protocol';
import type {
  botsBots,
  botsThreads,
  botsUsers,
} from '../db/schema.js';
import type { ThreadRecord, UserRecord } from './types.js';

export function parseTargetPreference(value: string): TargetPreference {
  const parsed = TargetPreferenceSchema.safeParse(value);
  return parsed.success ? parsed.data : 'auto';
}

export function toUserRecord(row: typeof botsUsers.$inferSelect): UserRecord {
  return {
    id: row.id,
    email: row.email,
    passwordHash: row.passwordHash,
    displayName: row.displayName,
    createdAt: row.createdAt.toISOString(),
  };
}

export function toBotDto(row: typeof botsBots.$inferSelect): BotDto {
  return {
    id: row.id,
    userId: row.userId,
    name: row.name,
    description: row.description,
    avatar: row.avatar,
    systemPrompt: row.systemPrompt,
    memoryNotes: row.memoryNotes,
    executionEnabled: row.executionEnabled,
    webSearchEnabled: row.webSearchEnabled,
    targetPreference: parseTargetPreference(row.targetPreference),
    isDefault: row.isDefault,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toThreadDto(row: typeof botsThreads.$inferSelect): ThreadDto {
  return {
    id: row.id,
    botId: row.botId,
    userId: row.userId,
    title: row.title,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function toThreadRecord(
  row: typeof botsThreads.$inferSelect,
): ThreadRecord {
  return {
    ...toThreadDto(row),
    sdkSessionId: row.sdkSessionId ?? null,
  };
}
