import { z } from 'zod';

export const UserDtoSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  displayName: z.string().min(1).max(100),
  createdAt: z.string(),
});

export type UserDto = z.infer<typeof UserDtoSchema>;

export const TargetPreferenceSchema = z.enum([
  'auto',
  'cloud_only',
  'prefer_desktop',
]);

export type TargetPreference = z.infer<typeof TargetPreferenceSchema>;

export const ExecutionTargetKindSchema = z.enum([
  'cloud_sandbox',
  'desktop_host',
]);

export type ExecutionTargetKind = z.infer<typeof ExecutionTargetKindSchema>;

export const DesktopPlatformSchema = z.enum(['darwin', 'win32', 'linux']);

export type DesktopPlatform = z.infer<typeof DesktopPlatformSchema>;

export const DesktopHostDtoSchema = z.object({
  id: z.string().min(1),
  machineId: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  platform: DesktopPlatformSchema,
  arch: z.string().min(1).max(32),
  appVersion: z.string().min(1).max(64),
  online: z.boolean(),
  remoteUseEnabled: z.boolean(),
  lastSeenAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export type DesktopHostDto = z.infer<typeof DesktopHostDtoSchema>;

export const ExecutionTargetStatusCodeSchema = z.enum([
  'uninitialized',
  'sleeping',
  'waking',
  'recreating',
  'ready',
  'connected',
  'offline',
  'unavailable',
]);

export type ExecutionTargetStatusCode = z.infer<
  typeof ExecutionTargetStatusCodeSchema
>;

export const ExecutionTargetStatusSchema = z.object({
  kind: ExecutionTargetKindSchema,
  status: ExecutionTargetStatusCodeSchema,
  label: z.string().min(1).max(160),
});

export type ExecutionTargetStatus = z.infer<typeof ExecutionTargetStatusSchema>;

export const BotDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  name: z.string().min(1).max(100),
  description: z.string().max(500),
  avatar: z.string().min(1).max(64),
  systemPrompt: z.string(),
  memoryNotes: z.string(),
  executionEnabled: z.boolean(),
  webSearchEnabled: z.boolean(),
  targetPreference: TargetPreferenceSchema,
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

/**
 * `cancelled` marks a tool call that was still running when its chat run was
 * stopped.
 */
export const ToolCallStatusSchema = z.enum([
  'running',
  'completed',
  'error',
  'cancelled',
]);
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;

export const ToolCallProjectionSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  status: ToolCallStatusSchema,
  summary: z.string(),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  isError: z.boolean().optional(),
});

export type ToolCallProjection = z.infer<typeof ToolCallProjectionSchema>;

export const ThreadMessageRoleSchema = z.enum(['user', 'assistant']);
export type ThreadMessageRole = z.infer<typeof ThreadMessageRoleSchema>;

export const ThreadMessageDtoSchema = z.object({
  id: z.string().min(1),
  role: ThreadMessageRoleSchema,
  content: z.string(),
  thinking: z.string().optional(),
  toolCalls: z.array(ToolCallProjectionSchema).optional(),
  createdAt: z.string(),
});

export type ThreadMessageDto = z.infer<typeof ThreadMessageDtoSchema>;
